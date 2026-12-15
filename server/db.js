'use strict';

/** SQLite 存储层：建表、批量写入、检索与聚合查询。 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker, isMainThread } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { normalize, stem, keyOf, stemOf, stripMention, stripAffixes, setAffixes, getAffixes } = require('./text');
const { classify } = require('./topics');
const { phase } = require('./watchdog');
const { PH } = require('./phases');
const fts = require('./fts');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = process.env.DANMU_DB || path.join(DATA_DIR, 'danmaku.db');

// 检索物化的命中上限：超过就回退到原 SQL，保证计数与分组永远是精确值。
// 故意不暴露给调用方 —— 让调用方传 cap 会诱使有人按 limit 传小值，直接把快路径关掉。
const SEARCH_HITS_CAP = Number(process.env.DANMU_SEARCH_HITS_CAP || 120000);
const SAMPLE_CACHE = new Map();
const SAMPLE_TTL = 60 * 1000;
const SAMPLE_MAX = 200;

/**
 * 弹幕指纹。斗鱼的 chatmsg 里没有唯一 ID（实测字段只有 uid/nn/txt/cst/level/bnn/bl/brid/col/ic），
 * 所以用「房间 + 毫秒时间 + 正文 + 类型」拼一个 key：
 * 同一房间同一毫秒出现两条一模一样的话，现实中不存在，可以安全当作重复。
 *
 * 为什么**不含 uid**：导出的库包默认是匿名的（uid 抹成 0），如果指纹里掺了 uid，
 * 同一条弹幕在匿名包和实名包里会算出两个 key，导入去重就失效了。
 * 而且指纹本身就是「房间+时间+正文」的哈希，从匿名包里反向猜出 uid 是可行的（uid 空间可枚举），
 * 所以匿名包里也不该留一个「由 uid 派生」的值。
 *
 * 代价：同一毫秒、两个不同用户发完全相同的话，会被当成一条。概率极低，且少算一条
 * 比「匿名包和实名包对不上、同一条算两次」轻得多。
 */
function messageKey(r) {
  // 录播条目自带稳定 ID（ext）；统一按 ext 去重，同一秒同一句、不同用户也不会互相顶掉。
  if (r.ext) {
    const raw = `${r.rid}|${r.ext}|${r.txt}`;
    return crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 22);
  }
  // cstRaw 只给被时钟钳制过的消息用：入库时间仍是钳制后的 cst，
  // 但补发重放的指纹必须和第一次到达时一致。
  const raw = `${r.rid}|${r.cstRaw != null ? r.cstRaw : r.cst}|${r.kind || 'chat'}|${r.txt}|${r.gfid || ''}`;
  return crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 22);
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA journal_size_limit = 67108864;


CREATE TABLE IF NOT EXISTS rooms (
  rid         INTEGER PRIMARY KEY,
  name        TEXT,
  owner       TEXT,
  owner_uid   TEXT,
  avatar      TEXT,
  cate        TEXT,
  status      TEXT,
  added_at    INTEGER,
  last_msg_at INTEGER,
  msg_count   INTEGER DEFAULT 0,
  auto_start  INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS messages (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  rid       INTEGER NOT NULL,
  room_name TEXT,
  uid       TEXT NOT NULL,
  nn        TEXT,
  txt       TEXT NOT NULL,
  ntxt      TEXT NOT NULL,
  cst       INTEGER NOT NULL,
  level     INTEGER DEFAULT 0,
  bnn       TEXT,
  bl        INTEGER DEFAULT 0,
  brid      INTEGER DEFAULT 0,
  kind      TEXT NOT NULL DEFAULT 'chat',
  gfid      TEXT,
  gfcnt     INTEGER DEFAULT 0,
  source    TEXT NOT NULL DEFAULT 'live',
  ext       TEXT,
  hkey      TEXT
);

CREATE INDEX IF NOT EXISTS idx_msg_rid_cst ON messages(rid, cst);
CREATE INDEX IF NOT EXISTS idx_msg_uid_cst ON messages(uid, cst);
CREATE INDEX IF NOT EXISTS idx_msg_cst     ON messages(cst);
CREATE INDEX IF NOT EXISTS idx_msg_rid_ntxt ON messages(rid, ntxt, cst);

CREATE TABLE IF NOT EXISTS vod_imports (
  show_id     TEXT PRIMARY KEY,
  vid         TEXT,
  title       TEXT,
  room_id     INTEGER,
  duration    INTEGER,
  total       INTEGER,
  imported    INTEGER,
  imported_at INTEGER
);

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- 收藏：按「房间 + 说法（stem）」收藏一句弹幕，同一句在同一房间只能收一次
CREATE TABLE IF NOT EXISTS favorites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  rid        INTEGER NOT NULL,
  stem       TEXT NOT NULL,
  txt        TEXT NOT NULL,
  room_name  TEXT,
  uid        TEXT,
  nn         TEXT,
  cst        INTEGER,
  note       TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (rid, stem)
);

CREATE TABLE IF NOT EXISTS follows (
  uid        TEXT PRIMARY KEY,
  nn         TEXT,
  note       TEXT,
  created_at INTEGER NOT NULL,
  special    INTEGER NOT NULL DEFAULT 0
);

-- 被去重层拦下的重复弹幕不直接丢掉：连发本身是「弹幕潮 / 复读」的信号，保留下来备查
CREATE TABLE IF NOT EXISTS dupes (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  rid    INTEGER NOT NULL,
  uid    TEXT NOT NULL,
  nn     TEXT,
  txt    TEXT NOT NULL,
  ntxt   TEXT,
  cst    INTEGER,
  level  INTEGER,
  bnn    TEXT,
  bl     INTEGER,
  kind   TEXT,
  reason TEXT,
  delta  INTEGER,
  at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dupes_rid_at ON dupes(rid, at);
CREATE INDEX IF NOT EXISTS idx_dupes_cst    ON dupes(cst);

-- 弹幕潮事件表：10 秒窗内同一句话被 ≥3 个不同用户刷出来，按「事件」而非「桶」记账。
-- 它有两个用途：①画像里算跟风度；②检索的共现挖掘里**剔除**刷屏窗口（不是加权）。
CREATE TABLE IF NOT EXISTS flood_events (
  rid         INTEGER NOT NULL,
  event_start INTEGER NOT NULL,
  phrase      TEXT NOT NULL,
  stem        TEXT,
  room_name   TEXT,
  msg_count   INTEGER,
  user_count  INTEGER,
  dur_ms      INTEGER,
  topic       TEXT,
  first_uid   TEXT,
  first_nn    TEXT,
  first_at    INTEGER,
  updated_at  INTEGER,
  PRIMARY KEY (rid, event_start, phrase)
);
CREATE INDEX IF NOT EXISTS idx_flood_rid_time ON flood_events(rid, event_start);
CREATE INDEX IF NOT EXISTS idx_flood_phrase   ON flood_events(phrase);
CREATE INDEX IF NOT EXISTS idx_flood_stem     ON flood_events(rid, stem);
CREATE INDEX IF NOT EXISTS idx_flood_start    ON flood_events(event_start);

-- 采集缺口：断线期间的数据是**永久丢失**的（实测斗鱼不补发），所以必须记下来。
-- 只在「重连成功」时写一条，from=断线前最后一条消息的时间，to=重连成功的时间。
-- 它存在的意义不是画虚线，而是让画像把缺口从「采集时长」分母里扣掉。
-- filled_by：将来用录播回放补上这段时，记下 showId，表示这段不再是盲区。
CREATE TABLE IF NOT EXISTS gaps (
  id         INTEGER PRIMARY KEY,
  rid        INTEGER NOT NULL,
  from_cst   INTEGER NOT NULL,
  to_cst     INTEGER NOT NULL,
  dur_ms     INTEGER NOT NULL,
  retries    INTEGER NOT NULL DEFAULT 0,
  filled_by  TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_gaps_rid ON gaps(rid, from_cst);

-- 本场「AI 看点」。斗鱼接口只给最近一场、没有日期维度，所以历史只能自己存。
-- (rid, hl_id) 做主键天然去重：同一场反复拉只更新时间戳和有变化的文本。
-- final=1 表示这一场已经下播、数据是全的（下播时由后台补拉一次）。
CREATE TABLE IF NOT EXISTS highlights (
  rid        INTEGER NOT NULL,
  hl_id      TEXT NOT NULL,
  show_id    TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL DEFAULT '',
  summary    TEXT NOT NULL DEFAULT '',
  descr      TEXT NOT NULL DEFAULT '',
  start_ms   INTEGER NOT NULL,
  end_ms     INTEGER NOT NULL DEFAULT 0,
  heat       INTEGER NOT NULL DEFAULT 0,
  final      INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  PRIMARY KEY (rid, hl_id)
);
CREATE INDEX IF NOT EXISTS idx_hl_start ON highlights(start_ms);
`;

function installSlowProbe(db) {
  // 只记写语句：SELECT/SCAN 由既有 phase 计时覆盖。>200ms 说明在等锁或磁盘。
  const isWrite = (sql) =>
    /^\s*(insert|update|delete|replace|begin|commit|rollback|create|drop|alter|vacuum)\b/i.test(
      String(sql)
    );
  const slow = (ms, sql) => {
    if (ms > 200 && isWrite(sql)) {
      console.warn(`[写慢] ${ms}ms sql=${String(sql).replace(/\s+/g, ' ').slice(0, 180)}`);
    }
  };
  return new Proxy(db, {
    get(t, p) {
      const v = Reflect.get(t, p);
      if (p === 'exec') {
        return (sql) => {
          const t0 = Date.now();
          try {
            return v.call(t, sql);
          } finally {
            slow(Date.now() - t0, sql);
          }
        };
      }
      if (p === 'prepare') {
        return (sql) => {
          const st = v.call(t, sql);
          // Node 26 的 node:sqlite 遇到超出安全整数范围的 run() 返回值会直接抛
          // ERR_OUT_OF_RANGE；contentless FTS5 的 DELETE 会把 last_insert_rowid
          // 置成一个超大哨兵值。给 run 单独准备一份 BigInt 读取的语句，读出后
          // 再转回 Number：普通写入的 changes/rowid 仍保持数字，FTS 哨兵不会让
          // 后续任何 DELETE/UPDATE 的 run() 崩掉（get/all 仍走原语句）。
          let runStmt = null;
          return new Proxy(st, {
            get(s, q) {
              const w = Reflect.get(s, q);
              if (q === 'run') {
                return (...a) => {
                  const t0 = Date.now();
                  try {
                    if (!runStmt) {
                      runStmt = v.call(t, sql);
                      if (typeof runStmt.setReadBigInts === 'function') runStmt.setReadBigInts(true);
                      else runStmt = s;
                    }
                    const r = runStmt.run(...a);
                    if (r && typeof r.changes === 'bigint') r.changes = Number(r.changes);
                    if (r && typeof r.lastInsertRowid === 'bigint') r.lastInsertRowid = Number(r.lastInsertRowid);
                    return r;
                  } finally {
                    slow(Date.now() - t0, sql);
                  }
                };
              }
              if (typeof w === 'function') return w.bind(s);
              return w;
            },
          });
        };
      }
      if (typeof v === 'function') return v.bind(t);
      return v;
    },
  });
}

function open(dbPath = DB_PATH, { readOnly = false } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  if (readOnly) {
    // 只读连接只做查询：不能跑 SCHEMA/迁移/建索引，否则会尝试写库。
    // busy_timeout 仍然要给：主线程在做库包导入、按日期清理时会持有写事务。
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA temp_store = MEMORY;');
    // worker 有独立页缓存；默认 8MB，实测 2.4M 行库里 76k 随机回表偏小，可用环境变量调大。
    const cacheMb = Math.max(1, Number(process.env.DANMU_SEARCH_CACHE_MB) || 8);
    db.exec(`PRAGMA cache_size = -${Math.round(cacheMb * 1024)};`);
    const mmapMb = Math.max(0, Number(process.env.DANMU_SEARCH_MMAP_MB) || 0);
    db.exec(`PRAGMA mmap_size = ${Math.round(mmapMb * 1024 * 1024)};`);
    // groupByTerms 的 disp 依赖前后缀表：只读打开也要加载，否则首屏文本会和主进程不一致。
    try {
      loadAffixes(db);
    } catch {
      /* 空库/新库还没有 meta 表时忽略，调用方会自己处理 */
    }
    return db;
  }
  db.exec(SCHEMA);

  // 老库迁移：补 source / ext 两列（CREATE TABLE IF NOT EXISTS 不会改已存在的表）
  const cols = new Set(db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
  if (!cols.has('source')) {
    db.exec("ALTER TABLE messages ADD COLUMN source TEXT NOT NULL DEFAULT 'live'");
  }
  if (!cols.has('ext')) {
    db.exec('ALTER TABLE messages ADD COLUMN ext TEXT');
  }
  if (!cols.has('hkey')) {
    db.exec('ALTER TABLE messages ADD COLUMN hkey TEXT');
  }
  if (!cols.has('topic')) {
    db.exec('ALTER TABLE messages ADD COLUMN topic TEXT');
  }
  if (!cols.has('stem')) {
    db.exec('ALTER TABLE messages ADD COLUMN stem TEXT');
  }
  const gapCols = new Set(db.prepare('PRAGMA table_info(gaps)').all().map((c) => c.name));
  if (!gapCols.has('reason')) {
    // reconnect = 运行中重连；downtime = 程序没开（关窗、重启、崩溃）
    db.exec("ALTER TABLE gaps ADD COLUMN reason TEXT NOT NULL DEFAULT 'reconnect'");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_topic ON messages(rid, topic, cst)');
  // 回填用 id 游标扫主键，不再依赖 topic 部分索引（建索引要全表扫，969MB 冷库实测 259 秒）。
  db.exec('DROP INDEX IF EXISTS idx_msg_topic_null');
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_stem  ON messages(rid, stem, cst)');
  // 检索结果「展开」查的是跨房间的说法（不带 rid），上面那个索引第一列是 rid，
  // 用不上；这里按 stem 打头再建一个，查询计划才能走索引而不是全表扫。
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_stem_all ON messages(stem, cst)');
  // 唯一索引放在迁移之后建：老库此时才刚补上 ext 列
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_ext ON messages(ext) WHERE ext IS NOT NULL');

  migrateDedupe(db);
  const dedupedByHkey = migrateHkeyV2(db);
  if (dedupedByHkey > 0) {
    // 指纹去掉 uid 之后，同毫秒同内容的重复行会合并；这里只做提示，不打断启动
    console.log(`[迁移] 指纹 v2 重算完成，合并了 ${dedupedByHkey} 条同毫秒同内容的弹幕`);
  }
  migrateStemV2(db);
  migrateTopicV2(db);
  migrateFollowSpecial(db);
  loadAffixes(db);

  // contentless_delete 的 automerge/deletemerge 持久在 fts_bg_config：
  // prune 崩溃 / 断电可能把它留在 0，之后所有写入都不合并，索引会慢慢退化。
  fts.repairConfig(db);

  db.exec('PRAGMA optimize');
  return db;
}

/**
 * 指纹改过一次：v1 掺了 uid，v2 去掉了。
 * 去 uid 是因为导出的匿名包会把 uid 抹成 0，掺 uid 的指纹会让「同一条弹幕」在
 * 匿名包和实名包里算出两个 key，导入去重直接失效；而且匿名包里留一个由 uid 派生的值，
 * 本身就有被反推的风险。
 *
 * 重算之后可能出现新的重复（两个不同用户在同一毫秒发了同样的话），按「留最早一行」清掉。
 */
function migrateHkeyV2(db) {
  const done = db.prepare('SELECT v FROM meta WHERE k = ?').get('hkey_v2');
  if (done && done.v === '1') return 0;

  const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!hasMeta) return 0;

  const rows = db.prepare('SELECT id, rid, uid, cst, kind, txt, gfid, ext FROM messages').all();
  const upd = db.prepare('UPDATE messages SET hkey = ? WHERE id = ?');

  db.exec('DROP INDEX IF EXISTS idx_msg_hkey');
  db.exec('BEGIN IMMEDIATE');
  for (const r of rows) upd.run(messageKey(r), r.id);
  db.exec('COMMIT');

  const before = rows.length;
  db.exec(`
    DELETE FROM messages
     WHERE hkey IS NOT NULL
       AND id NOT IN (SELECT MIN(id) FROM messages WHERE hkey IS NOT NULL GROUP BY hkey)
  `);
  const after = db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_hkey ON messages(hkey) WHERE hkey IS NOT NULL');
  db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('hkey_v2', '1');
  return before - after;
}

/** 老版本的一次性迁移：补 hkey、清重复、建索引（v1，含 uid） */
function migrateDedupe(db) {
  const done = db.prepare('SELECT v FROM meta WHERE k = ?').get('dedupe_v1');
  if (done && done.v === '1') return;

  const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!hasMeta) return;

  const rows = db.prepare('SELECT id, rid, uid, cst, kind, txt, gfid, ext FROM messages WHERE hkey IS NULL').all();
  if (rows.length) {
    const upd = db.prepare('UPDATE messages SET hkey = ? WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    for (const r of rows) upd.run(messageKey(r), r.id);
    db.exec('COMMIT');
  }

  // 同一 hkey 只留最早的一行
  db.exec(`
    DELETE FROM messages
     WHERE hkey IS NOT NULL
       AND id NOT IN (SELECT MIN(id) FROM messages WHERE hkey IS NOT NULL GROUP BY hkey)
  `);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_hkey ON messages(hkey) WHERE hkey IS NOT NULL');
  db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('dedupe_v1', '1');
}

/**
 * 用户配置的前后缀在进程启动时就要生效：stem 是入库时算的，
 * 如果在迁移之后才 set，新老数据会用两套口径，聚合结果就错位了。
 */
function loadAffixes(db) {
  try {
    const row = db.prepare('SELECT v FROM meta WHERE k = ?').get('affixes');
    if (row && row.v) setAffixes(JSON.parse(row.v));
  } catch {
    /* 配坏了就当没有 */
  }
}

/**
 * stem v2：剥掉开头的「@某人:」回覆前缀再折叠。
 * 不这么做的后果很直观——同一句刷屏因为回覆对象不同被拆成几十个 stem，
 * 列表里会出现一堆字面完全一样的行，各自标着 ×9 / ×8 / ×5，看着像去重失败。
 * 只重算 stem，不动 ntxt（检索仍按原文匹配，回复前缀也是原文的一部分）。
 */
/**
 * 词条分类表更新后（比如把「反串/圣贤」归进对立嘲讽），历史数据的 topic 要重算，
 * 否则只有新弹幕会用新表，画像里「发得最多的一类」会长期停在旧口径上。
 * 这里只把 topic 清空，真正的重算交给启动后的 backfillTopics 分批做。
 */
function migrateTopicV2(db) {
  const done = db.prepare('SELECT v FROM meta WHERE k = ?').get('topic_v2');
  if (done && done.v === '1') return;
  const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!hasMeta) return;
  db.exec("UPDATE messages SET topic = NULL WHERE kind = 'chat'");
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('topic_v2', '1');
}

/** 老库的 follows 没有 special 列：补上（特别关注 = 置顶分组，不改采集行为） */
function migrateFollowSpecial(db) {
  const cols = db.prepare('PRAGMA table_info(follows)').all();
  if (!cols.length) return;
  if (cols.some((c) => c.name === 'special')) return;
  db.exec('ALTER TABLE follows ADD COLUMN special INTEGER NOT NULL DEFAULT 0');
}

function migrateStemV2(db) {
  const done = db.prepare('SELECT v FROM meta WHERE k = ?').get('stem_v2');
  if (done && done.v === '1') return;
  const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!hasMeta) return;

  const rows = db.prepare("SELECT id, txt, stem FROM messages WHERE kind = 'chat'").all();
  const upd = db.prepare('UPDATE messages SET stem = ? WHERE id = ?');
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const s = stemOf(r.txt);
      if (s !== r.stem) {
        upd.run(s, r.id);
        changed++;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('stem_v2', '1');
  if (changed) console.log(`[迁移] 重算 ${changed} 条弹幕的聚合键（去掉 @回覆 前缀）`);
}

class Store {
  constructor(dbPath = DB_PATH, { readOnly = false } = {}) {
    phase(PH.STORE_OPEN_BEGIN);
    this.path = dbPath;
    this.readOnly = readOnly;
    this.db = open(dbPath, { readOnly });
    if (!readOnly) this.db = installSlowProbe(this.db);
    this._cache = new Map();
    // 用户聚合缓存：/api/users 的 GROUP BY uid 全表扫一次约 3 秒，缓存后按昵称筛选在内存里做。
    this._userIndex = null;
    this._userIndexAt = 0;
    this._userIndexPromise = null;
    // 清理/导入后索引失效：用 generation 防止在途旧 promise 把旧数据写回来。
    this._userIndexGen = 0;
    // worker 连续失败时退避，避免每个请求都重新拉一次 worker；启动期绝不回主线程同步建。
    this._userIndexFails = 0;
    this._userIndexRetryAt = 0;
    // /api/stats 的全表统计一次约 0.5 秒；SSE 首包和前端 15 秒刷新都会调，缓存 30 秒。
    this._statsCache = null;
    this._statsAt = 0;
    this._statsStale = false;
    this._statsRefreshing = false;
    // 房间汇总也是全表 GROUP BY rid；/api/stats 和 /api/rooms 都会调，和 stats 一起缓存。
    this._roomSummaryCache = null;
    this._roomSummaryAt = 0;
    // 排行榜说法聚合一次约 1 秒；60 秒内复用，手动刷新可绕过。
    this._phraseCache = new Map();
    this._affixBusy = false;
    // 画像全量聚合依赖两个自定义函数（Node 的 normalize / JS 的 length 口径）。
    // 注册失败时不要硬算：analysis.profile 会整条回退到 Node 全量。
    this.profileSql = false;
    try {
      this.db.function('normalize_text', { deterministic: true }, (value) => normalize(value));
      this.db.function('js_length', { deterministic: true }, (value) =>
        String(value == null ? '' : value).length
      );
      const probe = this.db
        .prepare("SELECT js_length('😅') AS len, normalize_text('哈哈！') AS norm")
        .get();
      if (Number(probe.len) !== 2 || String(probe.norm) !== '哈哈') {
        throw new Error('自定义函数自测不通过');
      }
      this.profileSql = true;
    } catch (err) {
      console.warn(`[画像] SQL 归一化函数不可用，改为 Node 全量兜底：${err.message}`);
    }
    phase(PH.STORE_OPEN_END);
  }

  /** 导入/清理后让下一次 stats() 重新统计，避免缓存显示旧数字。 */
  invalidateStats() {
    // 只标记过期，不清空：清空后下一次 stats() 会在请求路径上同步全量扫（冷态 15–25 秒）。
    if (this._statsCache) this._statsStale = true;
    else this._statsAt = 0;
    this._roomSummaryCache = null;
    this._roomSummaryAt = 0;
    this._phraseCache.clear();
  }

  /** 兼容外部显式初始化调用 */
  open() {
    return this;
  }

  /**
   * 库文件被外部删掉/挪走时，SQLite 会**静默**新建一个空库继续写：历史没了，界面却一切正常。
   * 每次落库前先确认文件还在，不在就抛错让采集器停下来报警（错误码 DB_FILE_GONE）。
   */
  assertDbFile() {
    if (!this.path) return;
    if (fs.existsSync(this.path)) return;
    const err = new Error('数据库文件不见了：' + this.path);
    err.code = 'DB_FILE_GONE';
    throw err;
  }

  /** 周期性 WAL 回收：PASSIVE 不阻塞读写；busy=1 时下次再试。 */
  checkpoint() {
    if (this.readOnly) return null;
    return this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
  }

  close() {
    this._closed = true;
    // 只读连接（检索/统计 worker）绝不能做 TRUNCATE checkpoint：
    // 它会拿写锁等读者，把主线程的 BEGIN IMMEDIATE 堵到 busy_timeout。
    // 只有主线程的写连接才在关闭时 checkpoint；worker 里做会拿写锁等读者，
    // 把主线程的首次写事务拖到 busy_timeout（实测 5.45s）。
    if (!this.readOnly && isMainThread) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        /* ignore */
      }
    }
    this.db.close();
  }

  /** 某房间（或全局）最近 N 条聊天弹幕，按时间正序返回便于前端直接追加 */
  recentMessages(rid, limit = 100) {
    const n = Math.min(Number(limit) || 100, 500);
    const rows = rid
      ? this.stmt(
          `SELECT id, rid, room_name, uid, nn, txt, cst, level, bnn, bl, source FROM messages
           WHERE rid = ? AND kind = 'chat' ORDER BY cst DESC LIMIT ?`
        ).all(Number(rid), n)
      : this.stmt(
          `SELECT id, rid, room_name, uid, nn, txt, cst, level, bnn, bl, source FROM messages
           WHERE kind = 'chat' ORDER BY cst DESC LIMIT ?`
        ).all(n);
    return rows.reverse();
  }

  /** 某房间最后一条聊天的时间戳（毫秒）；没有则 0。用于开机补记 downtime 缺口。 */
  lastMessageAt(rid) {
    const row = this.stmt(
      "SELECT MAX(cst) AS cst FROM messages WHERE rid = ? AND kind = 'chat' AND source = 'live'"
    ).get(Number(rid));
    return Number(row && row.cst) || 0;
  }

  stmt(sql) {
    let s = this._cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this._cache.set(sql, s);
    }
    return s;
  }

  exec(sql) {
    this.db.exec(sql);
  }

  // ---------- 房间 ----------

  upsertRoom(info) {
    const now = Date.now();
    this.stmt(
      `INSERT INTO rooms (rid, name, owner, owner_uid, avatar, cate, status, added_at, auto_start)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(rid) DO UPDATE SET
         name=excluded.name, owner=excluded.owner, owner_uid=excluded.owner_uid,
         avatar=excluded.avatar, cate=excluded.cate, status=excluded.status`
    ).run(
      Number(info.rid),
      info.name || String(info.rid),
      info.owner || '',
      info.ownerUid || '',
      info.avatar || '',
      info.cate || '',
      info.status || 'unknown',
      now
    );
  }

  listRooms() {
    // 这里原来带一个 `(SELECT COUNT(*) FROM messages WHERE rid = r.rid) AS stored`：
    // 每次调用都把全表计数重算一遍，而 index.js 随后会用 rooms_snapshot 覆盖 stored，
    // 算出来的值从未被用过。2.27M 行时热页 176ms，冷页/统计扫描时秒级。
    return this.stmt('SELECT * FROM rooms ORDER BY added_at ASC').all();
  }

  getRoom(rid) {
    return this.stmt('SELECT * FROM rooms WHERE rid = ?').get(Number(rid));
  }

  /** 录播导入用的占位房间：已存在（在采）就不动它，不存在则记一条 status='vod' 且不自动采集的记录 */
  ensureVodRoom({ rid, name, owner }) {
    if (!rid) return;
    this.stmt(
      `INSERT INTO rooms (rid, name, owner, owner_uid, avatar, cate, status, added_at, auto_start)
       VALUES (?, ?, ?, '', '', '', 'vod', ?, 0)
       ON CONFLICT(rid) DO NOTHING`
    ).run(Number(rid), name || `房间 ${rid}`, owner || '');
  }

  removeRoom(rid) {
    this.stmt('DELETE FROM rooms WHERE rid = ?').run(Number(rid));
  }

  /**
   * 删除房间 = 停止采集 + 删数据。以前只删 rooms 行，弹幕还留着，
   * 结果房间在「仅历史」里又冒出来——用户点了删除就该真的没了。
   */
  deleteRoomData(rid) {
    const id = Number(rid);
    let removed = 0;
    const hasFts = fts.tableExists(this.db);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasFts) {
        this.stmt(
          'DELETE FROM fts_bg WHERE rowid IN (SELECT id FROM messages WHERE rid = ?)'
        ).run(id);
      }
      removed = Number(this.stmt('DELETE FROM messages WHERE rid = ?').run(id).changes) || 0;
      this.stmt('DELETE FROM dupes WHERE rid = ?').run(id);
      this.stmt('DELETE FROM gaps WHERE rid = ?').run(id);
      this.stmt('DELETE FROM flood_events WHERE rid = ?').run(id);
      this.stmt('DELETE FROM highlights WHERE rid = ?').run(id);
      this.stmt('DELETE FROM rooms WHERE rid = ?').run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return removed;
  }

  /** 录播导入记录按房间清理（删房间时用）。 */
  removeVodImportsByRoom(rid) {
    return Number(this.stmt('DELETE FROM vod_imports WHERE room_id = ?').run(Number(rid)).changes) || 0;
  }

  setRoomStatus(rid, status, { keepAuto = false } = {}) {
    // 停止 = 用户不想采了，必须把 auto_start 也关掉，否则重启程序又自己连上去，
    // 用户看到的就是「我明明停了，它怎么又开始了」。
    // keepAuto：程序整体退出时的批量停止，此时不该动 auto_start。
    if (status === 'stopped' && !keepAuto) {
      this.stmt("UPDATE rooms SET status = ?, auto_start = 0 WHERE rid = ?").run(status, Number(rid));
      return;
    }
    if (status === 'online' || status === 'starting' || status === 'connecting' || status === 'live' || status === 'reconnecting') {
      this.stmt('UPDATE rooms SET status = ?, auto_start = 1 WHERE rid = ?').run(status, Number(rid));
      return;
    }
    this.stmt('UPDATE rooms SET status = ? WHERE rid = ?').run(status, Number(rid));
  }

  // ---------- 写入 ----------

  /** rows: {rid, roomName, uid, nn, txt, cst, level, bnn, bl, brid, kind, gfid, gfcnt, source, ext} */
  /**
   * 默认用 OR IGNORE：重复弹幕（重连补发、录播翻页重叠）靠 hkey / ext 的唯一索引挡掉，
   * 冲突不是错误，是预期行为。
   */
  insertBatch(rows, { ignore = true } = {}) {
    phase(PH.INSERT_BEGIN, rows.length);
    try {
      return this._insertBatch(rows, { ignore });
    } finally {
      phase(PH.INSERT_END);
    }
  }

  _insertBatch(rows, { ignore = true } = {}) {
    if (!rows.length) return { attempted: 0, inserted: 0, dupes: 0 };
    this.assertDbFile();
    const ins = this.stmt(
      `INSERT ${ignore ? 'OR IGNORE' : ''} INTO messages
         (rid, room_name, uid, nn, txt, ntxt, cst, level, bnn, bl, brid, kind, gfid, gfcnt, source, ext, hkey, topic, stem)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let inserted = 0;
    const w0 = process.hrtime.bigint();
    this.exec('BEGIN IMMEDIATE');
    const beginMs = Number(process.hrtime.bigint() - w0) / 1e6;
    phase(PH.W_BEGIN, Math.round(beginMs));
    try {
      for (const r of rows) {
        // 纯表情 / 纯符号的弹幕归一化后是空串，退回原文，否则它既搜不到也算不进潮
        const ntxt = keyOf(r.txt);
        const res = ins.run(
          Number(r.rid),
          r.roomName || '',
          String(r.uid || ''),
          r.nn || '',
          String(r.txt || '').slice(0, 500),
          ntxt.slice(0, 500),
          Number(r.cst) || Date.now(),
          Number(r.level) || 0,
          r.bnn || '',
          Number(r.bl) || 0,
          Number(r.brid) || 0,
          r.kind || 'chat',
          r.gfid || '',
          Number(r.gfcnt) || 0,
          r.source || 'live',
          r.ext || null,
          r.hkey || messageKey(r),
          r.topic || classify(r.txt || ''),
          stemOf(r.txt || '')
        );
        inserted += Number(res.changes) || 0;
      }
      const rowsMs = Number(process.hrtime.bigint() - w0) / 1e6 - beginMs;
      phase(PH.W_ROWS, Math.round(rowsMs));
      const c0 = process.hrtime.bigint();
      this.exec('COMMIT');
      const commitMs = Number(process.hrtime.bigint() - c0) / 1e6;
      const totalMs = Number(process.hrtime.bigint() - w0) / 1e6;
      phase(PH.W_COMMIT, Math.round(commitMs));
      if (totalMs > 200) {
        console.log(`[写] insertBatch rows=${rows.length} begin=${beginMs.toFixed(0)}ms rows=${rowsMs.toFixed(0)}ms commit=${commitMs.toFixed(0)}ms total=${totalMs.toFixed(0)}ms`);
      }
    } catch (err) {
      try {
        this.exec('ROLLBACK');
      } catch (e2) {
        err.message += ` (rollback: ${e2.message})`;
      }
      throw err;
    }
    return { attempted: rows.length, inserted, dupes: rows.length - inserted };
  }

  /** 被去重层拦下的连发弹幕：不计数但留档，供「弹幕潮」分析用 */
  insertDupes(rows) {
    if (!rows.length) return 0;
    const ins = this.stmt(
      `INSERT INTO dupes (rid, uid, nn, txt, ntxt, cst, level, bnn, bl, kind, reason, delta, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let n = 0;
    const f0 = process.hrtime.bigint();
    this.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        ins.run(
          Number(r.rid),
          String(r.uid || ''),
          r.nn || '',
          String(r.txt || '').slice(0, 500),
          keyOf(r.txt).slice(0, 500),
          Number(r.cst) || 0,
          Number(r.level) || 0,
          r.bnn || '',
          Number(r.bl) || 0,
          r.kind || 'chat',
          r.reason || 'replay',
          Number(r.delta) || 0,
          Date.now()
        );
        n++;
      }
      const insMs = Number(process.hrtime.bigint() - f0) / 1e6;
      phase(PH.F_INSERT, Math.round(insMs));
      const fc0 = process.hrtime.bigint();
      this.exec('COMMIT');
      const fCommitMs = Number(process.hrtime.bigint() - fc0) / 1e6;
      const fTotalMs = Number(process.hrtime.bigint() - f0) / 1e6;
      if (fTotalMs > 200) {
        console.log(`[写] insertDupes events=${n} loop=${insMs.toFixed(0)}ms commit=${fCommitMs.toFixed(0)}ms total=${fTotalMs.toFixed(0)}ms`);
      }
    } catch (err) {
      try {
        this.exec('ROLLBACK');
      } catch (e2) {
        err.message += ` (rollback: ${e2.message})`;
      }
      throw err;
    }
    return n;
  }

  dupesCount(since = 0) {    const row = this.db.prepare('SELECT COUNT(*) AS n FROM dupes WHERE at >= ?').get(since);
    return row ? row.n : 0;
  }

  /**
   * 重建弹幕潮事件（两段式）。
   *
   * 为什么不能「按桶相加」：`COUNT(DISTINCT uid)` 不可跨桶累加——两个 5 秒桶各有 3 个不同用户，
   * 相加得 6，但完全可能是同一批 3 个人各发两次；那样「一个人连刷」会被误判成「3 人跟风」。
   * 所以 5 秒桶只做**候选预筛**（只看条数），候选桶再回查 10 秒原始行，精确算 distinct uid。
   *
   * 这样既覆盖了跨桶的潮（[t,t+10) 与 [t-5,t+5) 两个窗口都会评估），又不用全量滑动重算。
   */
  rebuildFloods(opts = {}) {
    phase(PH.FLOOD_BEGIN, Number(opts && opts.rid) || 0);
    try {
      const r = this._computeFloodEvents(opts);
      return this._applyFloodEvents(r);
    } finally {
      phase(PH.FLOOD_END);
    }
  }

  /**
   * 只读一半：候选桶扫描 + 窗口探测 + 合并。慢的时候全在这里，worker 线程跑它，
   * 主线程只等结果；不写任何表。
   */
  _computeFloodEvents({
    rid = 0,
    since = 0,
    binMs = 5000,
    windowMs = 10000,
    minUsers = 3,
    minCount = 6,
    gapMs = 60000,
    maxDurMs = 300000,
  } = {}) {
    const scanFrom = Number(since) - maxDurMs;
    const where = ["kind = 'chat'", 'cst >= ?', "ntxt != ''"];
    const args = [scanFrom];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    const scan0 = process.hrtime.bigint();
    const cand = this.db
      .prepare(
        `SELECT rid, ntxt, CAST(cst / ${Number(binMs)} AS INTEGER) AS b, COUNT(*) AS c
         FROM messages WHERE ${where.join(' AND ')}
         GROUP BY rid, ntxt, b
         HAVING c >= ${Math.max(3, Math.ceil(Number(minCount) / 2))}`
      )
      .all(...args);
    const scanMs = Number(process.hrtime.bigint() - scan0) / 1e6;
    phase(PH.F_SCAN, Math.round(scanMs));
    if (!cand.length) return { events: [], candidates: 0, scanFrom, rid, minCount, stats: { scanMs, probeMs: 0, n: 0 } };

    const probe = this.db.prepare(
      `SELECT COUNT(*) AS c, COUNT(DISTINCT uid) AS u, MIN(cst) AS f, MAX(cst) AS t
       FROM messages
       WHERE rid = ? AND ntxt = ? AND kind = 'chat' AND cst >= ? AND cst < ?`
    );
    const probe0 = process.hrtime.bigint();
    const hits = new Map();
    const seenWin = new Set();
    const probeTimes = [];
    for (const c of cand) {
      const base = c.b * binMs;
      for (const start of [base - binMs, base]) {
        const key = `${c.rid}|${c.ntxt}|${start}`;
        if (seenWin.has(key)) continue;
        seenWin.add(key);
        const p0 = process.hrtime.bigint();
        const win = probe.get(c.rid, c.ntxt, start, start + windowMs);
        probeTimes.push(Number(process.hrtime.bigint() - p0) / 1e6);
        if (!win || win.c < minCount || win.u < minUsers) continue;
        let byPhrase = hits.get(c.rid);
        if (!byPhrase) {
          byPhrase = new Map();
          hits.set(c.rid, byPhrase);
        }
        const arr = byPhrase.get(c.ntxt) || [];
        arr.push({ s: Number(win.f), e: Number(win.t) + 1 });
        byPhrase.set(c.ntxt, arr);
      }
    }
    const probeMs = Number(process.hrtime.bigint() - probe0) / 1e6;
    phase(PH.F_PROBE, Math.round(probeMs));

    const events = [];
    for (const [ridNum, byPhrase] of hits) {
      for (const [phrase, wins] of byPhrase) {
        wins.sort((a, b) => a.s - b.s);
        const merged = [];
        for (const w of wins) {
          const last = merged[merged.length - 1];
          if (last && w.s - last.e <= gapMs && Math.max(last.e, w.e) - last.s <= maxDurMs) {
            last.e = Math.max(last.e, w.e);
          } else merged.push({ s: w.s, e: w.e });
        }
        for (const m of merged) events.push({ rid: Number(ridNum), phrase, s: m.s, e: m.e });
      }
    }

    const sorted = probeTimes.slice().sort((a, b) => a - b);
    const q = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
    const stats = {
      scanMs,
      probeMs,
      n: probeTimes.length,
      p50: q(0.5),
      p90: q(0.9),
      p99: q(0.99),
      max: sorted.length ? sorted[sorted.length - 1] : 0,
    };
    if (probeMs > 200 || scanMs > 200) {
      console.log(
        `[潮] flood probes n=${stats.n} p50=${stats.p50.toFixed(2)}ms p90=${stats.p90.toFixed(2)}ms p99=${stats.p99.toFixed(2)}ms max=${stats.max.toFixed(2)}ms total=${probeMs.toFixed(0)}ms scan=${scanMs.toFixed(0)}ms cand=${cand.length}`
      );
    }
    return { events, candidates: cand.length, scanFrom, rid, minCount, stats };
  }

  /** 写一半：短事务，只做 DELETE + 36 行 INSERT；必须在主线程（唯一写者）。 */
  _applyFloodEvents({ events = [], scanFrom = 0, rid = 0, candidates = 0, minCount = 6 } = {}) {
    phase(PH.F_APPLY_BEGIN, events.length);
    const stat = this.db.prepare(
      `SELECT COUNT(*) AS c, COUNT(DISTINCT uid) AS u, MIN(cst) AS f
       FROM messages WHERE rid = ? AND ntxt = ? AND kind = 'chat' AND cst >= ? AND cst < ?`
    );
    const firstRow = this.db.prepare(
      `SELECT uid, nn, cst FROM messages
       WHERE rid = ? AND ntxt = ? AND kind = 'chat' AND cst >= ? AND cst < ?
       ORDER BY cst ASC, id ASC LIMIT 1`
    );

    const ins = this.stmt(
      `INSERT OR REPLACE INTO flood_events
        (rid, event_start, phrase, stem, room_name, msg_count, user_count, dur_ms, topic, first_uid, first_nn, first_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const roomName = new Map();
    for (const r of this.db.prepare('SELECT rid, name FROM rooms').all()) roomName.set(Number(r.rid), r.name);

    let n = 0;
    let delMs = 0;
    const f0 = process.hrtime.bigint();
    this.exec('BEGIN IMMEDIATE');
    try {
      // 删旧事件和写新事件必须同一事务：中途失败回滚时旧事件还在，不会出现空窗。
      const del0 = process.hrtime.bigint();
      if (rid) this.db.prepare('DELETE FROM flood_events WHERE event_start >= ? AND rid = ?').run(scanFrom, Number(rid));
      else this.db.prepare('DELETE FROM flood_events WHERE event_start >= ?').run(scanFrom);
      delMs = Number(process.hrtime.bigint() - del0) / 1e6;
      phase(PH.F_APPLY_DELETE, Math.round(delMs));
      for (const ev of events) {
        const s = stat.get(ev.rid, ev.phrase, ev.s, ev.e);
        if (!s || s.c < minCount) continue;
        const f = firstRow.get(ev.rid, ev.phrase, ev.s, ev.e) || {};
        ins.run(
          ev.rid,
          Number(ev.s),
          ev.phrase,
          stemOf(ev.phrase),
          roomName.get(ev.rid) || '',
          Number(s.c),
          Number(s.u),
          Number(ev.e) - Number(ev.s),
          classify(ev.phrase),
          String(f.uid || ''),
          f.nn || '',
          Number(f.cst) || Number(ev.s),
          Date.now()
        );
        n++;
      }
      phase(PH.F_APPLY_INSERT, n);
      this.exec('COMMIT');
      phase(PH.F_APPLY_COMMIT, n);
    } catch (err) {
      try {
        this.exec('ROLLBACK');
      } catch (e2) {
        err.message += ` (rollback: ${e2.message})`;
      }
      throw err;
    }
    const applyMs = Number(process.hrtime.bigint() - f0) / 1e6;
    if (delMs > 200 || applyMs > 200) {
      console.log(`[潮] flood apply delete=${delMs.toFixed(0)}ms insert=${applyMs.toFixed(0)}ms events=${n}`);
    }
    return { events: n, candidates };
  }

  listFloods({ rid = 0, from = 0, to = 0, limit = 30, topic = '' } = {}) {
    const where = ['1 = 1'];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('event_start >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('event_start <= ?');
      args.push(Number(to));
    }
    if (topic) {
      where.push('topic = ?');
      args.push(String(topic));
    }
    return this.db
      .prepare(
        `SELECT rid, event_start, phrase, room_name, msg_count, user_count, dur_ms, topic, first_uid, first_nn, first_at
         FROM flood_events WHERE ${where.join(' AND ')}
         ORDER BY event_start DESC LIMIT ?`
      )
      .all(...args, Math.min(Number(limit) || 30, 300));
  }

  /** 某时间窗内落在弹幕潮里的 (rid, phrase, start, end)：供检索的共现挖掘剔除刷屏窗口 */
  floodRanges(rid, from, to) {
    return this.db
      .prepare(
        `SELECT rid, phrase, event_start AS s, event_start + dur_ms AS e
         FROM flood_events WHERE rid = ? AND event_start + dur_ms >= ? AND event_start <= ?`
      )
      .all(Number(rid), Number(from), Number(to));
  }

  /** 跟风度：这个用户有多少条发言落在弹幕潮窗口里（用 flood_events 一次 join 算完） */
  floodShare(uid) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                SUM(CASE WHEN EXISTS (
                  SELECT 1 FROM flood_events f
                  WHERE f.rid = m.rid AND f.phrase = m.ntxt
                    AND m.cst >= f.event_start AND m.cst < f.event_start + f.dur_ms
                ) THEN 1 ELSE 0 END) AS hit
         FROM messages m WHERE m.uid = ? AND m.kind = 'chat'`
      )
      .get(String(uid));
    const n = row ? Number(row.n) || 0 : 0;
    const hit = row ? Number(row.hit) || 0 : 0;
    return { total: n, inFlood: hit, share: n ? hit / n : 0 };
  }

  /**
   * 记一次采集缺口。只在重连成功时调用一次（断线重试期间不写，避免被退避碎片刷满）。
   * - 短于 MIN_GAP_MS 的抖动直接丢弃；
   * - 和已有缺口相邻（间隔 < MERGE_MS）时合并成一条，retries 累加。
   */
  addGap({ rid, from, to, retries = 0, minGapMs = 10000, mergeMs = 10000, reason = 'reconnect' }) {
    const a = Number(from) || 0;
    const b = Number(to) || 0;
    if (!a || !b || b <= a) return null;
    if (b - a < minGapMs) return null;

    const near = this.db
      .prepare(
        `SELECT * FROM gaps
         WHERE rid = ? AND filled_by IS NULL
           AND from_cst <= ? AND to_cst >= ?
         ORDER BY from_cst DESC LIMIT 1`
      )
      .get(Number(rid), b + mergeMs, a - mergeMs);

    if (near) {
      const nFrom = Math.min(Number(near.from_cst), a);
      const nTo = Math.max(Number(near.to_cst), b);
      this.db
        .prepare(
          'UPDATE gaps SET from_cst = ?, to_cst = ?, dur_ms = ?, retries = retries + ?, reason = ? WHERE id = ?'
        )
        .run(nFrom, nTo, nTo - nFrom, Number(retries) || 0, reason, near.id);
      return { id: near.id, merged: true, from: nFrom, to: nTo, durMs: nTo - nFrom, reason };
    }

    const res = this.db
      .prepare(
        'INSERT INTO gaps (rid, from_cst, to_cst, dur_ms, retries, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(Number(rid), a, b, b - a, Number(retries) || 0, reason, Date.now());
    return { id: Number(res.lastInsertRowid), merged: false, from: a, to: b, durMs: b - a, reason };
  }

  listGaps({ rid = 0, from = 0, to = 0, limit = 50 } = {}) {
    const where = [];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('to_cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('from_cst <= ?');
      args.push(Number(to));
    }
    const sql = `SELECT * FROM gaps ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY from_cst DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Number(limit));
  }

  /** 缺口总量：条数 + 毫秒。filled_by 不为空的（已用录播补上）不算。 */
  gapTotal({ rid = 0, from = 0, to = 0, includeFilled = false } = {}) {
    const where = [];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('to_cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('from_cst <= ?');
      args.push(Number(to));
    }
    if (!includeFilled) where.push('filled_by IS NULL');
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(dur_ms), 0) AS ms FROM gaps
                ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`)
      .get(...args);
    return { count: Number(row.n) || 0, ms: Number(row.ms) || 0 };
  }

  /** 用录播补上某段缺口后调用：标记为已填充，画像就不再把它当盲区。 */
  markGapFilled(rid, from, to, showId) {
    return this.db
      .prepare(
        `UPDATE gaps SET filled_by = ?
         WHERE rid = ? AND filled_by IS NULL AND from_cst <= ? AND to_cst >= ?`
      )
      .run(String(showId), Number(rid), Number(to), Number(from));
  }

  /**
   * 有效采集时间 = 跨度 − 缺口，画像的分母要用这个。
   * known 可传 stats 快照的 chat 口径字段 { chatFirst, chatLast, chatTotal }：
   * 无筛选时直接用快照，不再为了 MIN/MAX/COUNT 重扫全表。
   */
  coverage({ rid = 0, from = 0, to = 0, known = null } = {}) {
    let first = 0;
    let last = 0;
    let messages = 0;
    if (known) {
      // 兼容旧调用方/旧快照（只有 first/last/total）；有 chat* 时优先用 chat*。
      first = Number(known.chatFirst ?? known.first) || 0;
      last = Number(known.chatLast ?? known.last) || 0;
      messages = Number(known.chatTotal ?? known.total) || 0;
    } else {
      const where = ['kind = \'chat\''];
      const args = [];
      if (rid) {
        where.push('rid = ?');
        args.push(Number(rid));
      }
      if (from) {
        where.push('cst >= ?');
        args.push(Number(from));
      }
      if (to) {
        where.push('cst <= ?');
        args.push(Number(to));
      }
      const row = this.db
        .prepare(`SELECT MIN(cst) AS a, MAX(cst) AS b, COUNT(*) AS n FROM messages WHERE ${where.join(' AND ')}`)
        .get(...args);
      first = Number(row.a) || 0;
      last = Number(row.b) || 0;
      messages = Number(row.n) || 0;
    }
    const spanMs = last > first ? last - first : 0;
    const gap = this.gapTotal({ rid, from, to });
    const effectiveMs = Math.max(0, spanMs - gap.ms);
    const split = this.gapBreakdown({ rid, from, to });
    return {
      first,
      last,
      spanMs,
      gapCount: gap.count,
      gapMs: gap.ms,
      effectiveMs,
      messages,
      downtimeCount: split.downtime.count,
      downtimeMs: split.downtime.ms,
    };
  }

  /** 缺口按原因拆分：reconnect（运行中被掐）/ downtime（程序没开）。 */
  gapBreakdown({ rid = 0, from = 0, to = 0 } = {}) {
    const where = ['filled_by IS NULL'];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('to_cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('from_cst <= ?');
      args.push(Number(to));
    }
    const rows = this.db
      .prepare(
        `SELECT COALESCE(reason, 'reconnect') AS reason, COUNT(*) AS n, COALESCE(SUM(dur_ms), 0) AS ms
         FROM gaps WHERE ${where.join(' AND ')} GROUP BY COALESCE(reason, 'reconnect')`
      )
      .all(...args);
    const out = { reconnect: { count: 0, ms: 0 }, downtime: { count: 0, ms: 0 } };
    for (const r of rows) {
      const key = r.reason === 'downtime' ? 'downtime' : 'reconnect';
      out[key] = { count: Number(r.n) || 0, ms: Number(r.ms) || 0 };
    }
    return out;
  }

  /** 消息里出现过、但 rooms 表里没有的房间（房间记录被删/丢失时，历史不该跟着消失）。 */
  messageRoomSummary({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this._roomSummaryCache && now - this._roomSummaryAt < 60000) {
      return this._roomSummaryCache.map((r) => ({ ...r }));
    }
    // 只扫 (rid, cst) 覆盖索引，不碰表：原写法要读 room_name/source，必然全表扫（冷态 16 秒）。
    // 房间名从 rooms 表取；source='vod' 的判定先不做（等确认它显示在哪再用别的办法）。
    const rows = this.db
      .prepare('SELECT rid, COUNT(*) AS n, MAX(cst) AS last FROM messages GROUP BY rid')
      .all();
    const names = new Map(
      this.db
        .prepare('SELECT rid, name FROM rooms')
        .all()
        .map((r) => [Number(r.rid), r.name || ''])
    );
    // rooms 表里没有的房间（被删/归档）再按 rid 取一条最近的名字：走索引，1 行，不扫全表。
    const nameOf = (rid) => {
      const hit = names.get(rid);
      if (hit) return hit;
      try {
        const row = this.db
          .prepare("SELECT room_name FROM messages WHERE rid = ? AND room_name IS NOT NULL AND room_name <> '' ORDER BY cst DESC LIMIT 1")
          .get(rid);
        return row ? row.room_name : '';
      } catch {
        return '';
      }
    };
    this._roomSummaryCache = rows.map((r) => ({
      rid: Number(r.rid),
      name: nameOf(Number(r.rid)),
      n: Number(r.n) || 0,
      last: Number(r.last) || 0,
      vodOnly: false,
    }));
    this._roomSummaryAt = now;
    return this._roomSummaryCache.map((r) => ({ ...r }));
  }

  touchRooms(rows) {
    this.assertDbFile();
    const byRoom = new Map();
    for (const r of rows) {
      const cur = byRoom.get(r.rid) || { n: 0, last: 0 };
      cur.n++;
      cur.last = Math.max(cur.last, Number(r.cst) || 0);
      byRoom.set(r.rid, cur);
    }
    const upd = this.stmt(
      'UPDATE rooms SET msg_count = msg_count + ?, last_msg_at = MAX(COALESCE(last_msg_at, 0), ?) WHERE rid = ?'
    );
    for (const [rid, v] of byRoom) upd.run(v.n, v.last, rid);
  }

  // ---------- 收藏 ----------

  /** 这句说法最常出现在哪个房间（收藏时没指定房间就用它） */
  roomOfStem(stem) {
    const s = String(stem || '').trim();
    if (!s) return 0;
    const row = this.stmt(
      `SELECT rid FROM messages
        WHERE COALESCE(NULLIF(stem, ''), txt) = ? AND kind = 'chat'
        GROUP BY rid ORDER BY COUNT(*) DESC LIMIT 1`
    ).get(s);
    return row ? Number(row.rid) : 0;
  }

  addFavorite({ rid, stem, txt, roomName, uid, nn, cst, note = '' }) {
    const r = Number(rid);
    const s = String(stem || '').trim();
    if (!r || !s) throw new Error('缺少房间或说法');
    const existed = this.isFavorite(r, s);
    const info = this.stmt(
      `INSERT INTO favorites (rid, stem, txt, room_name, uid, nn, cst, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rid, stem) DO UPDATE SET note = excluded.note`
    ).run(r, s, String(txt || s), roomName || '', String(uid || ''), nn || '', Number(cst) || 0, note, Date.now());
    return { id: Number(info.lastInsertRowid), rid: r, stem: s, existed };
  }

  removeFavorite(id) {
    const r = this.stmt('DELETE FROM favorites WHERE id = ?').run(Number(id));
    return r.changes > 0;
  }

  /** 收藏列表：顺带把「现在有多少条 / 多少人 / 被 +1 几次」算出来，方便看这句还热不热 */
  listFavorites({ rid = 0 } = {}) {
    const where = rid ? 'WHERE f.rid = ?' : '';
    const args = rid ? [Number(rid)] : [];
    const rows = this.db
      .prepare(
        `SELECT f.*, r.name AS live_room_name,
                (SELECT COUNT(*) FROM messages m
                  WHERE m.rid = f.rid
                    AND (m.stem = f.stem OR ((m.stem IS NULL OR m.stem = '') AND m.txt = f.stem))
                    AND m.kind = 'chat') AS hits,
                (SELECT COUNT(DISTINCT m.uid) FROM messages m
                  WHERE m.rid = f.rid
                    AND (m.stem = f.stem OR ((m.stem IS NULL OR m.stem = '') AND m.txt = f.stem))
                    AND m.kind = 'chat') AS users
           FROM favorites f LEFT JOIN rooms r ON r.rid = f.rid
           ${where}
          ORDER BY f.created_at DESC`
      )
      .all(...args);
    // 排序需要全量列表，不能再截 200 条；+1 与排行榜口径一致：同说法条数 − 1（第一条是首发）
    return rows.map((r) => ({ ...r, plusOne: Math.max(0, Number(r.hits) - 1) }));
  }

  isFavorite(rid, stem) {
    return !!this.db
      .prepare('SELECT 1 FROM favorites WHERE rid = ? AND stem = ?')
      .get(Number(rid), String(stem));
  }

  // ---------- 录播导入 ----------

  saveVodImport(info) {
    this.stmt(
      `INSERT INTO vod_imports (show_id, vid, title, room_id, duration, total, imported, imported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(show_id) DO UPDATE SET
         title = excluded.title, room_id = excluded.room_id, duration = excluded.duration,
         total = excluded.total, imported = vod_imports.imported + excluded.imported,
         imported_at = excluded.imported_at`
    ).run(
      String(info.showId),
      String(info.vid || ''),
      info.title || '',
      Number(info.roomId) || 0,
      Number(info.duration) || 0,
      Number(info.total) || 0,
      Number(info.imported) || 0,
      Date.now()
    );
  }

  getVodImport(showId) {
    return this.stmt('SELECT * FROM vod_imports WHERE show_id = ?').get(String(showId));
  }

  listVodImports() {
    return this.stmt('SELECT * FROM vod_imports ORDER BY imported_at DESC LIMIT 200').all();
  }

  deleteVod(showId) {
    const like = `vod:${showId}:%`;
    const hasFts = fts.tableExists(this.db);
    let removed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasFts) {
        this.stmt(
          "DELETE FROM fts_bg WHERE rowid IN (SELECT id FROM messages WHERE source = 'vod' AND ext LIKE ?)"
        ).run(like);
      }
      removed = Number(
        this.stmt("DELETE FROM messages WHERE source = 'vod' AND ext LIKE ?").run(like).changes
      ) || 0;
      this.stmt('DELETE FROM vod_imports WHERE show_id = ?').run(String(showId));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return removed;
  }

  // ---------- 查询 ----------

  /**
   * 把一次检索的全部命中物化到 temp.hits，供计数和分组共用一次全表扫。
   *
   * 为什么要物化：检索的 WHERE 是 instr(ntxt, ?) > 0，走不了索引。原来
   * countSearchTerms 扫一遍、groupByTerms 的两条 SQL 各扫一遍，同一批命中被扫三次。
   * 物化后只扫一次，后面都在临时表上做小查询。
   *
   * 命中超过 SEARCH_HITS_CAP 时**不截断数据**，而是返回 truncated 让调用方回退到原 SQL：
   * 「50000+ / 样本」这类降级会静默改变计数和分组，检索结果宁可慢也不能变。
   */
  buildHits(terms, { rid, from, to, cap = SEARCH_HITS_CAP, ftsMatch = null, append = false } = {}) {
    const list = (terms || []).map(String).filter((t) => t);
    // 窄表：不搬 txt/room_name，展示行最后按 id 回 messages 只取 <=80 条。
    // g/len 在建表时算一次，分组/样本就不用再碰宽列。
    const HIT_SELECT =
      "id, rid, uid, nn, ntxt, COALESCE(NULLIF(stem, ''), txt) AS g, LENGTH(txt) AS len, cst, level, bnn, bl, brid, kind, source";
    const HIT_COLS =
      'id, rid, uid, nn, ntxt, g, len, cst, level, bnn, bl, brid, kind, source';
    if (append) {
      // 把第二路（共现）直接并进已有的 hits1，避免把 76k 精确/同义行重新物化一遍。
      // 用 id NOT IN + 索引去重：同一条弹幕可能同时命中精确词和共现词，不能计数两次。
      this.db.exec('CREATE INDEX IF NOT EXISTS temp.idx_hits_id ON hits(id)');
      const cond = [];
      const bind = [];
      if (ftsMatch && list.length) {
        cond.push('id IN (SELECT rowid FROM fts_bg WHERE fts_bg MATCH ?)');
        bind.push(String(ftsMatch));
      } else {
        cond.push(list.length ? `(${list.map(() => 'instr(ntxt, ?) > 0').join(' OR ')})` : '0');
        for (const t of list) bind.push(t);
      }
      if (rid) {
        cond.push('rid = ?');
        bind.push(Number(rid));
      }
      if (from) {
        cond.push('cst >= ?');
        bind.push(Number(from));
      }
      if (to) {
        cond.push('cst <= ?');
        bind.push(Number(to));
      }
      cond.push('id NOT IN (SELECT id FROM hits)');
      const sql = `INSERT INTO hits (${HIT_COLS})
        SELECT ${HIT_SELECT} FROM messages WHERE ${cond.join(' AND ')} LIMIT ${Number(cap) + 1}`;
      this.db.prepare(sql).run(...bind);
      // searchHits 的 ORDER BY cst DESC, id DESC LIMIT 需要这条索引，否则每次都全量排序。
      const n = Number(this.db.prepare('SELECT COUNT(*) AS c FROM hits').get().c) || 0;
      return { truncated: n > Number(cap), n };
    }
    this.dropHits();
    const args = [...list];
    // 词表为空也建一张空表：调用方随后会以 hits:true 查计数/分组，
    // 表不存在会直接报 "no such table"，比返回 0 条更糟。
    // ftsMatch：所有词（精确/同义/共现）拼成一条 FTS5 OR 表达式，一次拿并集；
    // 拿到候选后再在 temp.hits 上跑原来的 instr 互斥判断。
    // 注意不能用 instr 的 OR 分支混进同一条 SQL：EXPLAIN 会退化成 SCAN messages。
    if (ftsMatch && list.length) {
      const cond = ['id IN (SELECT rowid FROM fts_bg WHERE fts_bg MATCH ?)'];
      const bind = [String(ftsMatch)];
      if (rid) {
        cond.push('rid = ?');
        bind.push(Number(rid));
      }
      if (from) {
        cond.push('cst >= ?');
        bind.push(Number(from));
      }
      if (to) {
        cond.push('cst <= ?');
        bind.push(Number(to));
      }
      const sql = `CREATE TEMP TABLE hits AS
        SELECT ${HIT_SELECT}
        FROM messages WHERE ${cond.join(' AND ')} LIMIT ${Number(cap) + 1}`;
      this.db.prepare(sql).run(...bind);
    } else {
      const where = list.length ? [`(${list.map(() => 'instr(ntxt, ?) > 0').join(' OR ')})`] : ['0'];
      if (rid) {
        where.push('rid = ?');
        args.push(Number(rid));
      }
      if (from) {
        where.push('cst >= ?');
        args.push(Number(from));
      }
      if (to) {
        where.push('cst <= ?');
        args.push(Number(to));
      }
      // 列要覆盖 searchMessages / countSearchTerms / groupByTerms 读取的全部字段：
      // brid 只被 searchMessages 用、stem 只被 groupByTerms 用，漏一个就是静默少字段。
      // 这里**不加** kind='chat'，与 searchMessages、countSearchTerms 保持一致；
      // 分组只要聊天弹幕，由 groupByTerms 在临时表上再筛。
      this.db
        .prepare(
          `CREATE TEMP TABLE hits AS
           SELECT ${HIT_SELECT}
           FROM messages WHERE ${where.join(' AND ')} LIMIT ${Number(cap) + 1}`
        )
        .run(...args);
    }
    const n = Number(this.db.prepare('SELECT COUNT(*) AS c FROM hits').get().c) || 0;
    return { truncated: n > Number(cap), n };
  }

  /** 物化表用完就删：同一连接上残留的 temp.hits 会让下一次请求读到上一次的数据。 */
  dropHits() {
    try {
      this.db.exec('DROP TABLE IF EXISTS temp.hits');
    } catch {
      /* 临时表本来就不存在时忽略 */
    }
  }

  /**
   * 关键词检索（归一化子串匹配）。
   * @param {string[]} terms 归一化后的检索词
   */
  searchMessages(terms, { rid, from, to, limit = 300, offset = 0, cap = 2000 } = {}) {
    if (!terms.length) return [];
    const where = [];
    const args = [];
    const clauses = terms.map(() => 'instr(ntxt, ?) > 0');
    for (const t of terms) args.push(String(t));
    where.push(`(${clauses.join(' OR ')})`);
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    const sql =
      `SELECT id, rid, room_name, uid, nn, txt, cst, level, bnn, bl, brid, kind, source
       FROM messages WHERE ${where.join(' AND ')}
       ORDER BY cst DESC, id DESC LIMIT ? OFFSET ?`;
    args.push(Math.min(Number(limit) || 300, Number(cap) || 2000), Number(offset) || 0);
    return this.db.prepare(sql).all(...args);
  }

  /**
   * 共现挖掘的取样：只按 (cst, id) 全序**等距**取，和展示行怎么排无关。
   * 以前取最新 N 条，长命查询的 15 个窗口全挤在最近一段时间；等距取首尾+中间，
   * 窗口代表整段命中期。样本数不超过命中数时，取样数等于命中数。
   * 有物化表时从 hits 取（已带查询词/rid/from/to 过滤）；没有就回 messages 用同一条件。
   * messages 回退路径只用一趟扫描（窗口 + 递归位置），不要照抄 hits 的「COUNT + 窗口」两趟。
   */
  sampleHits(rid, n = 15, { terms = [], from, to, useHits = false } = {}) {
    const lim = Math.max(1, Math.min(Number(n) || 15, 200));
    const useRid = Number(rid) || 0;
    const pickPositions = (total) => {
      const count = Math.min(lim, total);
      const out = [];
      for (let i = 0; i < count; i++) {
        out.push(count === 1 ? 1 : Math.floor((i * (total - 1)) / (count - 1)) + 1);
      }
      return out;
    };
    // useHits 必须由调用方明确给出：非 v2 路径不会重建 hits，
    // 表里可能还留着上一条查询的命中，误用会让共现词和 total 串到别的词上。
    if (useHits) {
      try {
        const where = useRid ? ' WHERE rid = ?' : '';
        const args = useRid ? [useRid] : [];
        const total =
          Number(this.db.prepare(`SELECT COUNT(*) c FROM hits${where}`).get(...args).c) || 0;
        if (!total) return [];
        return this.db
          .prepare(
            `WITH ranked AS (
               SELECT id, rid, cst, ROW_NUMBER() OVER (ORDER BY cst ASC, id ASC) AS rn
               FROM hits${where}
             )
             SELECT id, rid, cst FROM ranked
             WHERE rn IN (SELECT value FROM json_each(?))
             ORDER BY cst ASC, id ASC`
          )
          .all(...args, JSON.stringify(pickPositions(total)));
      } catch {
        /* 没有 hits 表就退回 messages */
      }
    }
    const where = [];
    const args = [];
    // 必须带查询词：只按房间/时间取最新 15 条会把共现窗口挪到与搜索无关的弹幕上，
    // 不同词会挖出同一批共现词（实测 total 全一样）。
    const clauses = terms.map(() => 'instr(ntxt, ?) > 0');
    for (const t of terms) args.push(String(t));
    if (clauses.length) where.push(`(${clauses.join(' OR ')})`);
    if (useRid) {
      where.push('rid = ?');
      args.push(useRid);
    }
    if (from) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const sql =
      `WITH base AS MATERIALIZED (
         SELECT id, rid, cst,
                ROW_NUMBER() OVER (ORDER BY cst ASC, id ASC) AS rn,
                COUNT(*) OVER () AS total
         FROM messages${whereSql}
       ),
       lim AS (SELECT MIN(?, total) AS cnt, total FROM base LIMIT 1),
       pos(i, rn) AS (
         SELECT 0, 1
         UNION ALL
         SELECT i + 1,
                CASE WHEN l.cnt = 1 THEN 1
                     ELSE CAST((i + 1) * (l.total - 1) / (l.cnt - 1) AS INTEGER) + 1 END
         FROM pos, lim l WHERE i + 1 < l.cnt
       )
       SELECT b.id, b.rid, b.cst
       FROM base b JOIN pos p ON p.rn = b.rn
       ORDER BY b.cst ASC, b.id ASC`;
    return this.db.prepare(sql).all(...args, lim);
  }

  /**
   * 估算稀有度：按 id 顺读最近 n 行（顺序 I/O，比随机点查便宜一个数量级）。
   * 只用于决定走不走物化快路径；结果按词表缓存 60 秒。
   */
  countSample(terms, { n = 4000 } = {}) {
    const list = (terms || []).map(String).filter(Boolean);
    if (!list.length) return 0;
    const size = Math.min(Number(n) || 4000, 20000);
    const key = list.join('|') + '#' + size;
    const hit = SAMPLE_CACHE.get(key);
    if (hit && Date.now() - hit.at < SAMPLE_TTL) return hit.n;
    const rows = this.db
      .prepare('SELECT ntxt FROM messages WHERE id >= (SELECT MAX(id) FROM messages) - ?')
      .all(size);
    let c = 0;
    for (const r of rows) {
      const s = String(r.ntxt || '');
      if (list.some((t) => s.includes(t))) c++;
    }
    if (SAMPLE_CACHE.size >= SAMPLE_MAX) SAMPLE_CACHE.delete(SAMPLE_CACHE.keys().next().value);
    SAMPLE_CACHE.set(key, { at: Date.now(), n: c });
    return c;
  }

  /**
   * 从物化表取行：排序列与 searchMessages 一致（cst desc；同 cst 按 id desc，
   * 对齐 idx_msg_cst 反向扫的 rowid 顺序）。
   */
  searchHits({ limit = 300, offset = 0, cap = 2000 } = {}) {
    const rows = this.db
      .prepare(
        `SELECT id, rid, uid, nn, cst, level, bnn, bl, brid, kind, source
         FROM hits ORDER BY cst DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(Math.min(Number(limit) || 300, Number(cap) || 2000), Number(offset) || 0);
    if (!rows.length) return rows;
    // 窄表只搬 id；最终展示行（<=600）再回 messages 取原文/房间名。
    const ids = [...new Set(rows.map((r) => r.id))];
    const marks = ids.map(() => '?').join(',');
    const detail = new Map();
    const rs = this.db
      .prepare(`SELECT id, txt, room_name FROM messages WHERE id IN (${marks})`)
      .all(...ids);
    for (const r of rs) detail.set(String(r.id), r);
    return rows.map((r) => {
      const d = detail.get(String(r.id)) || {};
      return { ...r, txt: d.txt == null ? '' : d.txt, room_name: d.room_name || '' };
    });
  }

  /**
   * 按句子聚合召回结果：同一句话（stem 相同）只出一行，带上「多少条 / 多少人 / 首末时间」。
   * 弹幕潮里 24 个人刷同一句，逐条列出来没有信息量——列表该按句收敛，证据再展开。
   */
  groupByTerms(terms, { rid, from, to, limit = 40, hits = false, counts = null } = {}) {
    if (!hits && !terms.length) return [];
    const needCounts = !!counts;
    const where = [];
    const args = [];
    const source = hits ? 'hits' : 'messages';
    if (hits) {
      // 计数要覆盖 hits 里所有 kind（与 countSearchTerms 一致）；分组只要聊天弹幕。
      // 两者在同一次扫描里完成，计数在 JS 里先累加，再对非 chat 行跳过分组。
      if (!needCounts) where.push("kind = 'chat'");
    } else {
      where.push(`(${terms.map(() => 'instr(ntxt, ?) > 0').join(' OR ')})`);
      for (const t of terms) args.push(String(t));
      where.push("kind = 'chat'");
      if (rid) {
        where.push('rid = ?');
        args.push(Number(rid));
      }
      if (from) {
        where.push('cst >= ?');
        args.push(Number(from));
      }
      if (to) {
        where.push('cst <= ?');
        args.push(Number(to));
      }
    }
    // 组 = 房间 + 说法。同一句话在两个房间刷，分别成行，统计不混。
    // 一次窄扫描 + JS 归并：hits 只搬 rid/g/uid/cst/id/len；计数时再加 ntxt/kind。
    const cols = hits
      ? `rid, g, uid, cst, id, len${needCounts ? ', ntxt, kind' : ''}`
      : `rid, COALESCE(NULLIF(stem, ''), txt) AS g, uid, cst, id, LENGTH(txt) AS len`;
    const rows = this.db
      .prepare(
        `SELECT ${cols} FROM ${source}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
      )
      .all(...args);
    const cnt = needCounts ? { exact: 0, synonym: 0, cooccur: 0 } : null;
    const acc = new Map();
    for (const r of rows) {
      if (needCounts) {
        const nt = String(r.ntxt == null ? '' : r.ntxt);
        if (nt.includes(counts.exact)) cnt.exact++;
        else if (counts.synonyms.some((t) => nt.includes(t))) cnt.synonym++;
        else if (counts.cooccur.some((t) => nt.includes(t))) cnt.cooccur++;
        if (hits && r.kind !== 'chat') continue;
      }
      const k = `${r.rid}\u0000${r.g}`;
      let a = acc.get(k);
      if (!a) {
        a = { rid: r.rid, g: r.g, n: 0, users: new Set(), f: r.cst, l: r.cst,
              sampleId: r.id, sampleLen: -1, sampleCst: r.cst, firstId: r.id, firstCst: r.cst };
        acc.set(k, a);
      }
      a.n++;
      if (r.uid != null) a.users.add(r.uid);
      if (Number(r.cst) < Number(a.f)) a.f = r.cst;
      if (Number(r.cst) > Number(a.l)) a.l = r.cst;
      if (Number(r.cst) < Number(a.firstCst) ||
          (Number(r.cst) === Number(a.firstCst) && Number(r.id) < Number(a.firstId))) {
        a.firstId = r.id;
        a.firstCst = r.cst;
      }
      if (Number(r.len) > Number(a.sampleLen) ||
          (Number(r.len) === Number(a.sampleLen) && Number(r.cst) > Number(a.sampleCst))) {
        a.sampleId = r.id;
        a.sampleLen = r.len;
        a.sampleCst = r.cst;
      }
    }
    const top = [...acc.values()]
      .sort((x, y) => y.n - x.n || Number(y.l) - Number(x.l))
      .slice(0, Math.min(Number(limit) || 40, 200));
    const ids = [...new Set(top.flatMap((a) => [a.sampleId, a.firstId]))];
    const detail = new Map();
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      const rs = this.db
        .prepare(`SELECT id, room_name, uid, nn, txt, cst, level, bnn, bl, source FROM messages WHERE id IN (${marks})`)
        .all(...ids);
      for (const r of rs) detail.set(String(r.id), r);
    }
    const mapped = top.map((g) => {
      const sample = detail.get(String(g.sampleId)) || { txt: g.g, cst: g.f, rid: g.rid };
      const first = detail.get(String(g.firstId)) || sample;
      return {
        stem: g.g,
        n: Number(g.n),
        users: Number(g.users.size),
        first: Number(g.f),
        last: Number(g.l),
        rid: Number(g.rid),
        room: sample.room_name || first.room_name || '',
        id: sample.id,
        uid: sample.uid,
        nn: sample.nn,
        txt: sample.txt,
        disp: stripAffixes(stripMention(sample.txt || '')) || stripMention(sample.txt || ''),
        cst: sample.cst,
        level: sample.level,
        badge: sample.bnn ? `${sample.bnn} ${sample.bl}` : '',
        source: sample.source,
        firstUid: first.uid || '',
        firstNn: first.nn || '',
        firstTxt: first.txt || '',
        firstCst: Number(first.cst) || Number(g.f),
        firstRoom: first.room_name || sample.room_name || '',
      };
    });
    return needCounts ? { counts: cnt, groups: mapped } : mapped;
  }

  /** 某句话是哪些人在发：按人聚合，给「重复」一个可核对的下钻。 */
  sendersOfStem(g, { rid = 0, limit = 20 } = {}) {
    // 跨房间查询用不上 idx_msg_stem（第一列是 rid）；写成「stem 命中，空 stem 再看 txt」
    // 才能走 idx_msg_stem_all 的 MULTI-INDEX OR。别改回 COALESCE 表达式：那样会全表扫。
    const where = ["(stem = ? OR ((stem IS NULL OR stem = '') AND txt = ?))", "kind = 'chat'"];
    const args = [String(g), String(g)];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    return this.db
      .prepare(
        `SELECT uid, MAX(nn) AS nn, COUNT(*) AS n, MIN(cst) AS first, MAX(cst) AS last, MAX(source) AS source
         FROM messages WHERE ${where.join(' AND ')}
         GROUP BY uid ORDER BY last DESC, n DESC LIMIT ?`
      )
      .all(...args, Math.min(Number(limit) || 20, 100))
      .map((r) => ({
        uid: r.uid,
        nn: r.nn,
        n: Number(r.n),
        first: Number(r.first),
        last: Number(r.last),
        source: r.source,
      }));
  }

  /**
   * 排行榜：一段时间内发弹幕最多的人。
   * 按 uid 聚合，昵称取最后一次出现（改名后以新昵称为准），同时给出跨了几个房间。
   */
  topSenders({ rid, from, to, limit = 20, noSync = false } = {}) {
    const lim = Math.min(Number(limit) || 20, 100);
    // 全部时间、全部房间：直接复用启动时建好的用户索引，避免每次 GROUP BY 30 万行。
    // 指定房间或时间段仍走 SQL（索引没有 rid/时间维度）。
    if (!rid && from == null && to == null) {
      // 启动期 worker 还没建好时，绝不能在请求线程里同步建全量索引。
      if (!this._userIndex && noSync) return [];
      try {
        const idx = this._userIndex || this._buildUserIndex();
        if (!this._userIndex) {
          this._userIndex = idx;
          this._userIndexAt = Date.now();
        } else if (Date.now() - this._userIndexAt >= 5 * 60 * 1000) {
          this.warmUserIndex({ force: true });
        }
        return idx
          .filter((u) => u.chatN > 0)
          .sort((a, b) => b.chatN - a.chatN || b.chatLast - a.chatLast)
          .slice(0, lim)
          .map((u) => ({
            uid: u.uid,
            nn: u.nn,
            n: u.chatN,
            rooms: u.chatRooms,
            first: u.chatFirst,
            last: u.chatLast,
            level: u.chatLevel,
          }));
      } catch (err) {
        console.error('[用户索引] 发言榜回退全表查询：' + err.message);
      }
    }
    const where = ["kind = 'chat'"];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from != null) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to != null) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    return this.db
      .prepare(
        `SELECT uid, MAX(nn) AS nn, COUNT(*) AS n, COUNT(DISTINCT rid) AS rooms,
                MIN(cst) AS first, MAX(cst) AS last, MAX(level) AS level
         FROM messages WHERE ${where.join(' AND ')}
         GROUP BY uid ORDER BY n DESC, last DESC LIMIT ?`
      )
      .all(...args, lim)
      .map((r) => ({
        uid: r.uid,
        nn: r.nn,
        n: Number(r.n),
        rooms: Number(r.rooms),
        first: Number(r.first),
        last: Number(r.last),
        level: Number(r.level) || 0,
      }));
  }

  /**
   * 排行榜：一段时间内「被 +1 最多」的说法。
   * +1 次数 = 同一种说法的条数 − 1（第一条是首发，其余都是跟发）。
   * 按 stem 聚合，所以「哈哈哈」和「哈哈哈哈哈」算同一条；每行给出最典型的写法。
   */
  topPlusOne({ rid, from, to, limit = 20, cache = true, fresh = false } = {}) {
    // 复用 topPhrases：它用窗口函数一次就把每组的最长原文取出来。
    // 早先这里是「先聚合、再对每个组各查一次最长样本」，而那个 WHERE 是表达式、
    // 用不上索引，100 条榜要跑 100 次全表扫描（实测 2.6 秒）。
    return this.topPhrases({ rid, from, to, limit, min: 2, cache, fresh }).map((r) => ({
      ...r,
      plusOne: Number(r.n) - 1,
    }));
  }

  /**
   * 时间段内「说法」排行：按出现次数降序。
   * topPlusOne 是给排行榜看的（+1 口径），这个给时间线框选用（纯次数）。
   */
  // ---- 本场看点（斗鱼 AI 高光）----
  // 接口只给「最近一场」，所以这里把每次拉到的都落库，从而攒出历史。
  saveHighlights(rid, showId, list, { final = false } = {}) {
    if (!rid || !Array.isArray(list) || !list.length) return { added: 0, changed: 0 };
    const now = Date.now();
    const getStmt = this.db.prepare(
      'SELECT title, summary, descr, show_id, final FROM highlights WHERE rid = ? AND hl_id = ?'
    );
    const ins = this.db.prepare(
      `INSERT INTO highlights
         (rid, hl_id, show_id, title, summary, descr, start_ms, end_ms, heat, final, first_seen, last_seen)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(rid, hl_id) DO UPDATE SET
         show_id   = excluded.show_id,
         title     = excluded.title,
         summary   = excluded.summary,
         descr     = excluded.descr,
         start_ms  = excluded.start_ms,
         end_ms    = excluded.end_ms,
         heat      = excluded.heat,
         final     = MAX(highlights.final, excluded.final),
         last_seen = excluded.last_seen`
    );
    let added = 0;
    let changed = 0;
    this.db.exec('BEGIN');
    try {
      for (const it of list) {
        if (!it || !it.id || !it.start) continue;
        const hlId = String(it.id);
        const title = String(it.title || '');
        const summary = String(it.summary || '');
        const descr = String(it.desc || '');
        const sid = String(showId || '');
        const before = getStmt.get(Number(rid), hlId);
        ins.run(
          Number(rid), hlId, sid,
          title, summary, descr,
          Number(it.start), Number(it.end || 0), Number(it.heat || 0),
          final ? 1 : 0, now, now
        );
        if (!before) {
          added++;
          continue;
        }
        // heat/end_ms 每轮都会变，不当作“内容更新”，否则每 3 分钟广播一次。
        if (
          before.title !== title ||
          before.summary !== summary ||
          before.descr !== descr ||
          String(before.show_id || '') !== sid ||
          (final && Number(before.final) === 0)
        ) {
          changed++;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { added, changed };
  }

  // 下播时补拉一次，把这场标记为「已收尾、数据是全的」。
  // 优先按本轮快照里出现过的 hl_id 限定；没有 ids 时才退回 showId / 当天窗口，
  // 绝不按 rid 全量更新（同 rid 可能有其它场次）。
  markHighlightsFinal(rid, { ids = null, showId = '', fromMs = 0 } = {}) {
    if (!rid) return 0;
    if (Array.isArray(ids) && ids.length) {
      const stmt = this.db.prepare('UPDATE highlights SET final = 1 WHERE rid = ? AND hl_id = ?');
      let changes = 0;
      this.db.exec('BEGIN');
      try {
        for (const id of new Set(ids.map(String))) {
          changes += Number(stmt.run(Number(rid), id).changes) || 0;
        }
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
      return changes;
    }
    const sid = String(showId || '');
    if (sid) {
      return Number(this.db.prepare('UPDATE highlights SET final = 1 WHERE rid = ? AND show_id = ?')
        .run(Number(rid), sid).changes) || 0;
    }
    if (fromMs > 0) {
      return Number(this.db.prepare('UPDATE highlights SET final = 1 WHERE rid = ? AND start_ms >= ?')
        .run(Number(rid), Number(fromMs)).changes) || 0;
    }
    return 0;
  }

  // 某天某房间的看点（按开始时间倒序，最新在上）
  highlightsOfDay({ rid = 0, from, to, limit = 200 } = {}) {
    const where = ['start_ms > 0'];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from != null) {
      where.push('start_ms >= ?');
      args.push(Number(from));
    }
    if (to != null) {
      where.push('start_ms <= ?');
      args.push(Number(to));
    }
    const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    return this.db
      .prepare(
        `SELECT rid, hl_id AS id, show_id AS showId, title, summary, descr AS "desc",
                start_ms AS start, end_ms AS "end", heat, final
           FROM highlights WHERE ${where.join(' AND ')}
          ORDER BY start_ms DESC LIMIT ?`
      )
      .all(...args, lim);
  }

  _cachePhrases(key, at, rows) {
    if (this._phraseCache.size > 100) this._phraseCache.clear();
    this._phraseCache.set(key, { at, rows });
  }

  topPhrases({ rid, from, to, limit = 50, min = 2, cache = true, fresh = false } = {}) {
    const where = ["kind = 'chat'"];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from != null) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to != null) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    const w = where.join(' AND ');
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const minV = Math.max(Number(min) || 1, 1);
    const key = `${rid || 0}|${from == null ? 'n' : Number(from)}|${to == null ? 'n' : Number(to)}|${lim}|${minV}`;
    const now = Date.now();
    if (cache && !fresh) {
      const hit = this._phraseCache.get(key);
      if (hit && now - hit.at < 60000) return hit.rows.map((r) => ({ ...r }));
    }
    const groups = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(stem, ''), txt) AS g,
                COUNT(*) AS n, COUNT(DISTINCT uid) AS users,
                MIN(cst) AS first, MAX(cst) AS last
           FROM messages WHERE ${w}
          GROUP BY g HAVING n >= ?
          ORDER BY n DESC, users DESC LIMIT ?`
      )
      .all(...args, minV, lim);
    if (!groups.length) {
      if (cache) this._cachePhrases(key, now, []);
      return [];
    }

    // 每组取一版"最长原文"当展示样本：一条查询用窗口函数拿，避免 N+1
    const marks = groups.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT g, txt FROM (
           SELECT COALESCE(NULLIF(stem, ''), txt) AS g, txt,
                  ROW_NUMBER() OVER (
                    PARTITION BY COALESCE(NULLIF(stem, ''), txt)
                    ORDER BY LENGTH(txt) DESC, id DESC
                  ) AS rn
             FROM messages WHERE ${w} AND COALESCE(NULLIF(stem, ''), txt) IN (${marks})
         ) WHERE rn = 1`
      )
      .all(...args, ...groups.map((g) => g.g));
    const sampleOf = new Map(rows.map((r) => [r.g, r.txt]));

    const out = groups.map((r) => {
      const sample = sampleOf.get(r.g) || r.g;
      return {
        phrase: r.g,
        n: Number(r.n),
        plusOne: Number(r.n) - 1,
        users: Number(r.users),
        first: Number(r.first),
        last: Number(r.last),
        sample,
        disp: stripAffixes(stripMention(sample)) || sample,
      };
    });
    if (cache) this._cachePhrases(key, now, out);
    return out;
  }

  /** 指定房间/时间段的聊天原文，供词频统计用（新的在前） */
  chatRows({ rid, from, to, limit = 8000 } = {}) {
    const where = ["kind = 'chat'", 'ntxt != \'\''];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from != null) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to != null) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    return this.db
      .prepare(
        `SELECT rid, txt, ntxt, cst FROM messages
          WHERE ${where.join(' AND ')} ORDER BY cst DESC LIMIT ?`
      )
      .all(...args, Math.min(Math.max(Number(limit) || 8000, 1), 20000));
  }

  /** 时间线的分桶计数：返回稀疏数组 [{b, c}]，b 是从 from 起的第几个桶 */
  minuteSeries({ rid, from, to, bucketMs = 60000 } = {}) {
    const where = ["kind = 'chat'", 'cst >= ?', 'cst < ?'];
    const args = [Number(from), Number(to)];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    const size = Math.max(Number(bucketMs) || 60000, 1000);
    return this.db
      .prepare(
        `SELECT CAST((cst - ?) / ${size} AS INTEGER) AS b, COUNT(*) AS c
           FROM messages WHERE ${where.join(' AND ')}
          GROUP BY b ORDER BY b`
      )
      .all(Number(from), ...args)
      .map((r) => ({ b: Number(r.b), c: Number(r.c) }));
  }

  /** 词频统计：命中词在指定时间范围内的出现次数（用于判断样本是否充足） */  countMatches(terms, { rid, from, to } = {}) {
    return this.countByTerms(terms, { rid, from, to });
  }

  /**
   * 精确计数：命中 include 任意一词、且不命中 exclude 任意一词的条数。
   * 检索的三路召回会重叠（精确命中的句子往往也含同义词），用 exclude 做互斥，
   * 这样「共 N 条」是真实条数，而不是把这一页拿到的行数当总数。
   */
  countByTerms(include, { exclude = [], rid, from, to } = {}) {
    if (!include.length) return 0;
    const where = [];
    const args = [];
    where.push(`(${include.map(() => 'ntxt LIKE ?').join(' OR ')})`);
    for (const t of include) args.push(`%${t}%`);
    for (const t of exclude) {
      where.push('ntxt NOT LIKE ?');
      args.push(`%${t}%`);
    }
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where.join(' AND ')}`)
      .get(...args);
    return Number(row.n) || 0;
  }

  /**
   * 检索三路计数一次扫完：精确 / 同义（排除精确）/ 强相关（排除前两者）。
   * 原来调用 countByTerms 三次，每次都是一遍 ntxt LIKE 全表扫（实测 386ms）；
   * 合并成一条 CASE SUM 后只扫一遍。
   */
  countSearchTerms({ exact, synonyms = [], cooccur = [], rid, from, to, hits = false } = {}) {
    if (!exact) return { exact: 0, synonym: 0, cooccur: 0 };
    const args = [];
    const hitAny = (terms) => {
      if (!terms.length) return '0';
      return (
        '(' +
        terms
          .map((t) => {
            args.push(String(t));
            return 'instr(ntxt, ?) > 0';
          })
          .join(' OR ') +
        ')'
      );
    };
    // 每个词只查一次，放进 CTE 算标志位，再在外面 SUM；不要重复扫。
    // 注意：exactA/synA/coocA 在下面 SQL 里各**只出现一次**。同一个表达式展开两次
    // 会让占位符数量与 args 错位，SQLite 按出现顺序编号、缺的参数变 NULL，
    // NOT NULL 落到 ELSE —— 表现为某一路计数恒为 0，且不报错。
    const exactA = hitAny([exact]);
    const synA = hitAny(synonyms);
    const coocA = hitAny(cooccur);
    const where = [];
    // hits 里的 rid/from/to 在建表时已经过滤过，这里不能再加一遍（参数会错位）。
    if (!hits) {
      if (rid) {
        where.push('rid = ?');
        args.push(Number(rid));
      }
      if (from) {
        where.push('cst >= ?');
        args.push(Number(from));
      }
      if (to) {
        where.push('cst <= ?');
        args.push(Number(to));
      }
    }
    const source = hits ? 'hits' : 'messages';
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    // 只有精确词时不必算另外两路标志位；单独 COUNT 比 CTE 快一倍。
    if (!synonyms.length && !cooccur.length) {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS exact_n FROM ${source} WHERE ${[exactA, ...where].join(' AND ')}`)
        .get(...args);
      return { exact: Number(row.exact_n) || 0, synonym: 0, cooccur: 0 };
    }
    const row = this.db
      .prepare(
        `WITH f AS (
           SELECT
             CASE WHEN ${exactA} THEN 1 ELSE 0 END AS e,
             CASE WHEN ${synA} THEN 1 ELSE 0 END AS s,
             CASE WHEN ${coocA} THEN 1 ELSE 0 END AS c
           FROM ${source} ${whereSql}
         )
         SELECT
           SUM(e) AS exact_n,
           SUM(CASE WHEN s = 1 AND e = 0 THEN 1 ELSE 0 END) AS syn_n,
           SUM(CASE WHEN c = 1 AND e = 0 AND s = 0 THEN 1 ELSE 0 END) AS cooc_n
         FROM f`
      )
      .get(...args);
    return {
      exact: Number(row.exact_n) || 0,
      synonym: Number(row.syn_n) || 0,
      cooccur: Number(row.cooc_n) || 0,
    };
  }

  /**
   * 一次扫描返回每个词的真实命中数（共现降频用）。
   * 只在 buildHits 截断时才调用，正常检索不走这里。
   */
  countTerms(terms, { rid, from, to } = {}) {
    const list = (terms || []).map(String).filter(Boolean);
    if (!list.length) return [];
    const args = [];
    const sums = list.map((term, i) => {
      args.push(term);
      return `SUM(CASE WHEN instr(ntxt, ?) > 0 THEN 1 ELSE 0 END) AS t${i}`;
    });
    const where = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from != null) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to != null) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    const row = this.db
      .prepare(`SELECT ${sums.join(', ')} FROM messages${where.length ? ' WHERE ' + where.join(' AND ') : ''}`)
      .get(...args);
    return list.map((term, i) => ({ term, n: Number(row[`t${i}`]) || 0 }));
  }

  /**
   * 按 FTS 统计每个词的真实命中数（共现词高频/占比闸门用）。
   * 只走倒排索引，不做 instr 全表扫描；索引不完整、表不存在或词切不出 bigram 时返回 null，
   * 调用方据此退回窗口计数，不能把 countTerms() 的全表扫描带进每次检索。
   */
  countTermsFts(terms, { rid, from, to } = {}) {
    const list = (terms || []).map((t) => (t == null ? '' : String(t)));
    if (!list.length) return [];
    if (this._ftsReady !== true) return null;
    if (!fts.tableExists(this.db)) return null;
    try {
      const lastId = Number(fts.metaGet(this.db, fts.LAST_ID_KEY) || 0);
      const maxId = Number(this.db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM messages').get().m) || 0;
      if (lastId < maxId) return null;
    } catch {
      return null;
    }
    const where = [];
    const args = [];
    if (rid) {
      where.push('m.rid = ?');
      args.push(Number(rid));
    }
    if (from != null) {
      where.push('m.cst >= ?');
      args.push(Number(from));
    }
    if (to != null) {
      where.push('m.cst <= ?');
      args.push(Number(to));
    }
    const whereSql = where.length ? ' AND ' + where.join(' AND ') : '';
    const sql = `SELECT COUNT(*) AS n FROM messages m
                 WHERE m.id IN (SELECT rowid FROM fts_bg WHERE fts_bg MATCH ?)${whereSql}`;
    try {
      // 无 rid/时间筛选时直接数 FTS 文档，不读 messages；索引完整（lastId >= maxId）
      // 且 _ftsReady 时才走到这里，行数应与 messages 一一对应。
      const rawStmt = where.length ? null : this.db.prepare('SELECT COUNT(*) AS n FROM fts_bg WHERE fts_bg MATCH ?');
      const stmt = where.length ? this.db.prepare(sql) : null;
      const out = [];
      for (const term of list) {
        const match = fts.matchExpr([term]);
        if (!match) return null;
        const n = rawStmt ? rawStmt.get(match).n : stmt.get(match, ...args).n;
        out.push({ term, n: Number(n) || 0 });
      }
      return out;
    } catch {
      return null;
    }
  }

  /**
   * FTS OR 并集命中数（共现占比闸门的分母/分子去重用）。
   * 无 rid/from/to 时直接数 fts_bg 文档（快）；带筛选时 join messages 过滤。
   * 索引未就绪/不完整或任一词切不出 token 时返回 null，调用方保留旧近似算法。
   */
  countFtsUnion(terms, { rid, from, to } = {}) {
    const list = (terms || []).map((t) => (t == null ? '' : String(t)));
    if (!list.length) return 0;
    if (this._ftsReady !== true) return null;
    if (!fts.tableExists(this.db)) return null;
    try {
      const lastId = Number(fts.metaGet(this.db, fts.LAST_ID_KEY) || 0);
      const maxId = Number(this.db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM messages').get().m) || 0;
      if (lastId < maxId) return null;
    } catch {
      return null;
    }
    const match = fts.matchExpr(list);
    if (!match) return null;
    const where = [];
    const args = [];
    if (rid) {
      where.push('m.rid = ?');
      args.push(Number(rid));
    }
    if (from != null) {
      where.push('m.cst >= ?');
      args.push(Number(from));
    }
    if (to != null) {
      where.push('m.cst <= ?');
      args.push(Number(to));
    }
    const whereSql = where.length ? ' AND ' + where.join(' AND ') : '';
    const sql = `SELECT COUNT(*) AS n FROM messages m
                 WHERE m.id IN (SELECT rowid FROM fts_bg WHERE fts_bg MATCH ?)${whereSql}`;
    try {
      const rawStmt = where.length ? null : this.db.prepare('SELECT COUNT(*) AS n FROM fts_bg WHERE fts_bg MATCH ?');
      const stmt = where.length ? this.db.prepare(sql) : null;
      const row = rawStmt ? rawStmt.get(match) : stmt.get(match, ...args);
      return Number(row.n) || 0;
    } catch {
      return null;
    }
  }

  /** 某段时间窗口内的弹幕（共现分析用） */
  windowMessages(rid, from, to, limit = 3000) {
    return this.db
      .prepare(
        `SELECT txt, ntxt, cst FROM messages
         WHERE rid = ? AND cst BETWEEN ? AND ? AND kind = 'chat'
         ORDER BY cst ASC LIMIT ?`
      )
      .all(Number(rid), Number(from), Number(to), limit);
  }

  /** 房间背景语料样本（最近 N 条） */
  roomSample(rid, limit = 5000) {
    return this.db
      .prepare(
        `SELECT txt, ntxt, cst FROM messages WHERE rid = ? AND kind = 'chat'
         ORDER BY cst DESC LIMIT ?`
      )
      .all(Number(rid), limit);
  }

  userMessages(uid, { rid, from, to, limit = 3000, cap = 200000 } = {}) {
    const where = ['uid = ?'];
    const args = [String(uid)];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    args.push(Math.min(Number(limit) || 3000, Number(cap) || 200000));
    return this.db
      .prepare(
        `SELECT id, rid, room_name, uid, nn, txt, cst, level, bnn, bl, brid, kind, source
         FROM messages WHERE ${where.join(' AND ')}
         ORDER BY cst ASC LIMIT ?`
      )
      .all(...args);
  }

  // 分页取某用户的全部弹幕（按时间倒序，用自增 id 做游标；不聚合、不去重）
  // 关键词里的 % _ \ 要转义：不然用户输入一个 % 就把整库捞出来了
  static likeEscape(s) {
    return String(s).replace(/[\\%_]/g, (c) => '\\' + c);
  }

  userMessagesPage(uid, { beforeId = 0, limit = 200, rid = 0, q = '' } = {}) {
    const where = ['uid = ?'];
    const args = [String(uid)];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    const kw = String(q || '').trim();
    if (kw) {
      where.push("ntxt LIKE ? ESCAPE '\\'");
      args.push(`%${Store.likeEscape(kw)}%`);
    }
    if (beforeId) {
      where.push('id < ?');
      args.push(Number(beforeId));
    }
    args.push(Math.min(Number(limit) || 200, 1000));
    const rows = this.db
      .prepare(
        `SELECT id, rid, room_name, uid, nn, txt, cst, level, bnn, bl, kind, source, topic
         FROM messages WHERE ${where.join(' AND ')}
         ORDER BY id DESC LIMIT ?`
      )
      .all(...args);
    return { rows, nextBefore: rows.length ? rows[rows.length - 1].id : 0 };
  }

  /** 这个用户说过的总条数；带 q 时给「匹配多少条」。 */
  userMessagesCount(uid, { rid = 0, q = '' } = {}) {
    const where = ['uid = ?'];
    const args = [String(uid)];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    const kw = String(q || '').trim();
    if (kw) {
      where.push("ntxt LIKE ? ESCAPE '\\'");
      args.push(`%${Store.likeEscape(kw)}%`);
    }
    return Number(this.db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE ${where.join(' AND ')}`).get(...args).c);
  }


  userTotals(uid) {    return this.db
      .prepare(
        `SELECT COUNT(*) AS total, MIN(cst) AS first, MAX(cst) AS last,
                COUNT(DISTINCT rid) AS rooms, COUNT(DISTINCT date(cst/1000,'unixepoch','localtime')) AS days,
                MAX(level) AS max_level
         FROM messages WHERE uid = ? AND kind = 'chat'`
      )
      .get(String(uid));
  }

  /**
   * 画像的全量聚合（一次扫描）：条数、长度和、短文本数、夜间数、归一化去重数。
   * 长度用 js_length（String#length，UTF-16 码元）和旧画像的 m.txt.length 对齐；
   * 夜间用 SQLite localtime 取小时，与 Node getHours() 在同一时区。
   */
  userProfileAgg(uid) {
    if (!this.profileSql) return null;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                SUM(js_length(txt)) AS len_sum,
                SUM(CASE WHEN js_length(txt) <= 3 THEN 1 ELSE 0 END) AS short_n,
                SUM(CASE WHEN CAST(strftime('%H', cst / 1000, 'unixepoch', 'localtime') AS INTEGER) < 6
                         THEN 1 ELSE 0 END) AS night_n,
                COUNT(DISTINCT normalize_text(txt)) AS uniq
           FROM messages WHERE uid = ? AND kind = 'chat'`
      )
      .get(String(uid));
    return {
      n: Number(row.n) || 0,
      lenSum: Number(row.len_sum) || 0,
      shortN: Number(row.short_n) || 0,
      nightN: Number(row.night_n) || 0,
      uniq: Number(row.uniq) || 0,
    };
  }

  /** 最近 N 条 chat（倒序）；画像的 recent/sample/文本指标都从这里切。 */
  userRecent(uid, limit = 50) {
    const n = Math.max(1, Math.min(Number(limit) || 50, 5000));
    return this.db
      .prepare(
        `SELECT id, rid, room_name, uid, nn, txt, cst, level, bnn, bl, brid, kind, source, topic
           FROM messages WHERE uid = ? AND kind = 'chat'
          ORDER BY cst DESC, id DESC LIMIT ?`
      )
      .all(String(uid), n);
  }

  /** Node 全量兜底用：只取算指标需要的两列。 */
  userProfileRows(uid) {
    return this.db
      .prepare("SELECT txt, cst FROM messages WHERE uid = ? AND kind = 'chat'")
      .all(String(uid));
  }

  userRoomBreakdown(uid, limit = 12) {
    return this.db
      .prepare(
        `SELECT rid, room_name, COUNT(*) AS n, MIN(cst) AS first, MAX(cst) AS last
         FROM messages WHERE uid = ? AND kind = 'chat'
         GROUP BY rid ORDER BY n DESC LIMIT ?`
      )
      .all(String(uid), limit);
  }

  userHourly(uid) {
    return this.db
      .prepare(
        `SELECT CAST(strftime('%H', cst/1000, 'unixepoch', 'localtime') AS INTEGER) AS h,
                COUNT(*) AS n
         FROM messages WHERE uid = ? AND kind = 'chat' GROUP BY h`
      )
      .all(String(uid));
  }

  /** 按天统计某个用户说了多少条（「历史弹幕」那张图用） */
  userDaily(uid, { days = 30 } = {}) {
    return this.db
      .prepare(
        `SELECT strftime('%Y-%m-%d', cst/1000, 'unixepoch', 'localtime') AS day,
                COUNT(*) AS n
           FROM messages WHERE uid = ? AND kind = 'chat'
          GROUP BY day ORDER BY day DESC LIMIT ?`
      )
      .all(String(uid), Number(days) || 30)
      .map((r) => ({ day: r.day, n: Number(r.n) }));
  }

  /** 关注列表 */
  addFollow({ uid, nn = '', note = '' }) {
    const u = String(uid || '').trim();
    if (!u) throw new Error('缺少用户 UID');
    const existed = !!this.db.prepare('SELECT 1 FROM follows WHERE uid = ?').get(u);
    this.db
      .prepare(
        `INSERT INTO follows (uid, nn, note, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET nn = excluded.nn, note = excluded.note`
      )
      .run(u, String(nn || ''), String(note || ''), Date.now());
    return { uid: u, existed };
  }

  /** 设为 / 取消特别关注（只影响列表分组，不影响采集） */
  setFollowSpecial(uid, special) {
    const info = this.db
      .prepare('UPDATE follows SET special = ? WHERE uid = ?')
      .run(special ? 1 : 0, String(uid || ''));
    return Number(info.changes) > 0;
  }

  removeFollow(uid) {
    const info = this.db.prepare('DELETE FROM follows WHERE uid = ?').run(String(uid || ''));
    return Number(info.changes) > 0;
  }

  isFollowing(uid) {
    return !!this.db.prepare('SELECT 1 FROM follows WHERE uid = ?').get(String(uid || ''));
  }

  followState(uid) {
    const r = this.db.prepare('SELECT special FROM follows WHERE uid = ?').get(String(uid || ''));
    return { following: !!r, special: !!(r && r.special) };
  }

  listFollows() {
    return this.db
      .prepare(
        `SELECT f.uid, f.nn, f.note, f.created_at, f.special,
                (SELECT COUNT(*) FROM messages m WHERE m.uid = f.uid AND m.kind = 'chat') AS total,
                (SELECT MAX(m.cst) FROM messages m WHERE m.uid = f.uid AND m.kind = 'chat') AS last_at,
                (SELECT m.nn FROM messages m WHERE m.uid = f.uid AND m.kind = 'chat'
                  ORDER BY m.cst DESC LIMIT 1) AS last_nn
           FROM follows f ORDER BY f.special DESC, f.created_at DESC`
      )
      .all()
      .map((r) => ({
        uid: String(r.uid),
        nn: r.nn || r.last_nn || '',
        note: r.note || '',
        created_at: Number(r.created_at),
        special: Number(r.special) === 1,
        total: Number(r.total),
        last_at: r.last_at ? Number(r.last_at) : 0,
      }));
  }

  userTopTexts(uid, limit = 15) {
    return this.db
      .prepare(
        `SELECT txt, COUNT(*) AS n FROM messages
         WHERE uid = ? AND kind = 'chat' AND length(txt) > 1
         GROUP BY txt ORDER BY n DESC LIMIT ?`
      )
      .all(String(uid), limit);
  }

  userBadges(uid) {
    return this.db
      .prepare(
        `SELECT bnn, bl, brid, COUNT(*) AS n FROM messages
         WHERE uid = ? AND bnn != '' AND kind = 'chat'
         GROUP BY bnn, bl, brid ORDER BY n DESC LIMIT 8`
      )
      .all(String(uid));
  }

  /** 送礼次数（非 chatmsg 事件条数） */
  userGifts(uid) {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE uid = ? AND kind != 'chat'`)
      .get(String(uid));
    return row ? Number(row.n) : 0;
  }

  _mapUserIndexRows(rows) {
    return rows.map((r) => ({
      uid: String(r.uid),
      nn: r.nn == null ? '' : String(r.nn),
      n: Number(r.n) || 0,
      last: Number(r.last) || 0,
      rooms: Number(r.rooms) || 0,
      chatN: Number(r.chat_n) || 0,
      chatFirst: Number(r.chat_first) || 0,
      chatLast: Number(r.chat_last) || 0,
      chatRooms: Number(r.chat_rooms) || 0,
      chatLevel: Number(r.chat_level) || 0,
    }));
  }

  /** 建一次用户聚合索引；findUsers 之后在内存里筛选，不再每次扫 30 万条。 */
  _buildUserIndex() {
    const rows = this.db
      .prepare(
        `SELECT m.uid,
                (SELECT nn FROM messages m2
                  WHERE m2.uid = m.uid AND m2.kind = 'chat' AND m2.nn != ''
                  ORDER BY m2.cst DESC, m2.id DESC LIMIT 1) AS nn,
                COUNT(*) AS n, MAX(m.cst) AS last, COUNT(DISTINCT m.rid) AS rooms,
                MIN(CASE WHEN m.kind = 'chat' THEN m.cst END) AS chat_first,
                MAX(CASE WHEN m.kind = 'chat' THEN m.cst END) AS chat_last,
                SUM(CASE WHEN m.kind = 'chat' THEN 1 ELSE 0 END) AS chat_n,
                COUNT(DISTINCT CASE WHEN m.kind = 'chat' THEN m.rid END) AS chat_rooms,
                MAX(CASE WHEN m.kind = 'chat' THEN m.level END) AS chat_level
         FROM messages m WHERE m.uid != '' GROUP BY m.uid ORDER BY n DESC`
      )
      .all();
    return this._mapUserIndexRows(rows);
  }

  /**
   * 在 worker 里建用户索引，主线程只负责替换结果。
   * 这样每 5 分钟重建一次时，采集/HTTP 不会被 3 秒的同步全表聚合卡住。
   */
  _buildUserIndexAsync() {
    if (!this.path || this.path === ':memory:') {
      return Promise.resolve(this._buildUserIndex());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const worker = new Worker(path.join(__dirname, 'user-index-worker.js'), {
        workerData: { dbPath: this.path },
      });
      const finish = (err, rows) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(this._mapUserIndexRows(rows));
      };
      worker.once('message', (msg) => {
        if (msg && msg.ok) finish(null, msg.rows || []);
        else finish(new Error((msg && msg.error) || 'worker 未返回结果'));
      });
      worker.once('error', (err) => finish(err));
      worker.once('exit', (code) => {
        if (!settled) finish(new Error('worker 退出码 ' + code));
      });
    });
  }

  /**
   * 预热/刷新用户索引。索引本身要全表聚合一次（约 3 秒），所以放在启动后做；
   * 5 分钟内直接复用，过期时先返回旧索引、后台再刷新。
   */
  userIndexAsOf() {
    return this._userIndex ? this._userIndexAt : 0;
  }

  /** 按 UID 取最近一次使用的昵称；昵称只是显示值，身份始终是 UID。 */
  latestName(uid) {
    const r = this.db
      .prepare(
        `SELECT nn FROM messages
          WHERE uid = ? AND kind = 'chat' AND nn != ''
          ORDER BY cst DESC, id DESC LIMIT 1`
      )
      .get(String(uid));
    return r && r.nn != null ? String(r.nn) : '';
  }

  /** 某个 UID 用过的昵称及各自时间范围；按最近使用倒序。 */
  userNames(uid, limit = 12) {
    const lim = Math.min(50, Math.max(1, Number(limit) || 12));
    return this.db
      .prepare(
        `SELECT nn, COUNT(*) AS n, MIN(cst) AS first, MAX(cst) AS last
           FROM messages
          WHERE uid = ? AND kind = 'chat' AND nn != ''
          GROUP BY nn
          ORDER BY last DESC, n DESC
          LIMIT ?`
      )
      .all(String(uid), lim);
  }

  warmUserIndex({ force = false } = {}) {
    const ttl = 5 * 60 * 1000;
    if (!force && this._userIndex && Date.now() - this._userIndexAt < ttl) {
      return Promise.resolve(this._userIndex);
    }
    if (this._userIndexPromise) return this._userIndexPromise;
    // worker 刚失败过：60 秒内不要再为每个请求重新拉 worker，直接用旧索引/空态。
    if (!force && this._userIndexRetryAt && Date.now() < this._userIndexRetryAt) {
      return Promise.resolve(this._userIndex || []);
    }
    const gen = this._userIndexGen;
    const p = this._buildUserIndexAsync()
      .then((rows) => {
        if (gen !== this._userIndexGen) return this._userIndex || [];
        this._userIndex = rows;
        this._userIndexAt = Date.now();
        this._userIndexFails = 0;
        this._userIndexRetryAt = 0;
        return rows;
      })
      .catch((err) => {
        // 旧 generation 的失败不能再碰当前索引。
        if (gen !== this._userIndexGen) return this._userIndex || [];
        // 启动期绝不回主线程同步建 1.6M 用户索引；保留旧索引并退避，下一次由请求或定时器再试。
        this._userIndexFails += 1;
        this._userIndexRetryAt = Date.now() + 60 * 1000;
        if (this._userIndexFails === 1) {
          console.error(`[用户索引] worker 构建失败，60 秒内不重试：${err.message}`);
        }
        return this._userIndex || [];
      })
      .finally(() => {
        // 只清自己那一代；旧 promise 完成时不能把新 promise 的句柄擦掉。
        if (gen === this._userIndexGen && this._userIndexPromise === p) {
          this._userIndexPromise = null;
        }
      });
    this._userIndexPromise = p;
    return p;
  }

  /**
   * 让用户索引失效：清空旧索引、作废在途 promise，并异步预热新一代。
   * 消费点要用 topSendersAsync / findUsersAsync，否则第一次请求仍会同步重建。
   */
  invalidateUserIndex() {
    this._userIndexGen += 1;
    this._userIndex = null;
    this._userIndexAt = 0;
    this._userIndexPromise = null;
    this._userIndexFails = 0;
    this._userIndexRetryAt = 0;
    this.warmUserIndex({ force: true }).catch((err) => {
      console.warn('[用户索引] 清理后预热失败：' + err.message);
    });
  }

  /** /api/board 与 /api/users 用异步入口：等 worker 建完，避免主线程同步全表聚合。 */
  async topSendersAsync(opts = {}) {
    await this.warmUserIndex();
    if (!this._userIndex) return [];
    return this.topSenders({ ...opts, noSync: true });
  }

  async findUsersAsync(q, limit = 20) {
    await this.warmUserIndex();
    if (!this._userIndex) return [];
    return this.findUsers(q, limit, { noSync: true });
  }

  _filterUsers(raw, limit) {
    const q = raw.toLowerCase();
    let rows = raw
      ? this._userIndex.filter(
          (u) => u.uid === raw || u.nn.toLowerCase().includes(q)
        )
      : this._userIndex;
    if (raw) {
      // 完全同名/UID 优先，再按发言量；列表要能完整滚动，不能截断候选。
      const exact = [];
      const rest = [];
      for (const u of rows) {
        if (u.uid === raw || (u.nn || '').toLowerCase() === q) exact.push(u);
        else rest.push(u);
      }
      rows = exact.concat(rest);
    }
    const out = limit > 0 ? rows.slice(0, limit) : rows;
    return out.map((u) => ({
      uid: u.uid,
      nn: u.nn,
      n: u.n,
      last: u.last,
      rooms: u.rooms,
      level: Number(u.chatLevel) || 0,
    }));
  }

  /** 昵称或 uid 模糊查找用户；q 为空时按发言量列出活跃用户 */
  findUsers(q, limit = 20, { noSync = false } = {}) {
    const raw = String(q || '').trim();
    const asked = Number(limit);
    const lim = Number.isFinite(asked) ? Math.trunc(asked) : 20;
    const ttl = 5 * 60 * 1000;
    if (this._userIndex && Date.now() - this._userIndexAt < ttl) {
      return this._filterUsers(raw, lim);
    }
    if (!this._userIndex) {
      if (noSync) return [];
      try {
        this._userIndex = this._buildUserIndex();
        this._userIndexAt = Date.now();
      } catch (err) {
        console.error('[用户索引] 构建失败，回退全表查询：' + err.message);
      }
    }
    if (this._userIndex) {
      if (Date.now() - this._userIndexAt >= ttl) this.warmUserIndex({ force: true });
      return this._filterUsers(raw, lim);
    }
    // 索引建不起来时的兜底：保持旧行为，至少还能查
    const sqlLimit = lim > 0 ? lim : -1;
    if (!raw) {
      return this.db
        .prepare(
          `SELECT uid, nn, COUNT(*) AS n, MAX(cst) AS last, COUNT(DISTINCT rid) AS rooms
           FROM messages WHERE uid != '' GROUP BY uid ORDER BY n DESC LIMIT ?`
        )
        .all(sqlLimit);
    }
    return this.db
      .prepare(
        `SELECT uid, nn, COUNT(*) AS n, MAX(cst) AS last, COUNT(DISTINCT rid) AS rooms
         FROM messages
         WHERE (uid = ? OR nn LIKE ?)
         GROUP BY uid, nn ORDER BY n DESC LIMIT ?`
      )
      .all(raw, `%${raw}%`, sqlLimit);
  }

  stats({ fresh = false } = {}) {
    phase(PH.STATS_BEGIN);
    try {
      return this._stats({ fresh });
    } finally {
      phase(PH.STATS_END);
    }
  }

  _stats({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this._statsCache) {
      if (!this._statsStale && now - this._statsAt < 30000) return { ...this._statsCache };
      // 过期：先把旧值给出去，后台再算。请求路径不再等这条慢查询。
      // 注意：node:sqlite 是同步的，后台刷新仍会占主线程一会儿；真正不阻塞要等 worker。
      this._refreshStatsSoon();
      return { ...this._statsCache };
    }
    return this._computeStats();
  }

  _refreshStatsSoon() {
    if (this._statsRefreshing) return;
    this._statsRefreshing = true;
    setImmediate(() => {
      if (this._closed) {
        this._statsRefreshing = false;
        return;
      }
      try {
        this._computeStats();
      } catch (err) {
        console.log(`[统计] 后台刷新失败：${err.message}`);
      } finally {
        this._statsRefreshing = false;
      }
    });
  }

  _computeStats() {
    const now = Date.now();
    // 拆成三条：合并写法会建 TEMP B-TREE 做 DISTINCT，冷页时比三条分开慢得多。
    phase(PH.STATS_Q1);
    const total = this.db.prepare('SELECT COUNT(*) AS total FROM messages').get();
    phase(PH.STATS_Q2);
    const users = this.db.prepare('SELECT COUNT(DISTINCT uid) AS users FROM messages').get();
    phase(PH.STATS_Q3);
    const range = this.db.prepare('SELECT MIN(cst) AS first, MAX(cst) AS last FROM messages').get();
    const today = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages
         WHERE cst >= strftime('%s','now','localtime','start of day','utc') * 1000`
      )
      .get();
    const file = this.path || DB_PATH;
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    // WAL 里可能还有没 checkpoint 的页，按 -wal 文件补上，避免界面显示偏小
    const wal = `${file}-wal`;
    const walSize = fs.existsSync(wal) ? fs.statSync(wal).size : 0;
    this._statsCache = {
      total: total.total,
      users: users.users,
      first: range.first,
      last: range.last,
      today: today.n,
      dbBytes: size + walSize,
    };
    this._statsAt = now;
    this._statsStale = false;
    return { ...this._statsCache };
  }

  metaGet(k, def = null) {
    const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k);
    return row ? row.v : def;
  }

  metaSet(k, v) {
    this.db
      .prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, String(v));
  }

  /**
   * 应用新的前后缀配置：存盘、生效、把历史弹幕的聚合键重算一遍。
   * 重算是必须的——不重算的话，只有新弹幕会用新规则，同一句话在新老数据里
   * 停在两个不同的 stem 上，列表看着还是「重复」。
   */
  async applyAffixes(cfg, { onProgress } = {}) {
    if (this._affixBusy) {
      const err = new Error('前后缀正在重算，请稍后再试');
      err.code = 'AFFIX_BUSY';
      throw err;
    }
    this._affixBusy = true;
    try {
      const clean = {
        prefixes: [...new Set((cfg.prefixes || []).map((s) => String(s).trim()).filter(Boolean))],
        suffixes: [...new Set((cfg.suffixes || []).map((s) => String(s).trim()).filter(Boolean))],
      };
      // 先标记 dirty：中途退出/崩溃时，下次启动知道历史 stem 可能只重算了一半。
      // 必须在改全局配置之前写，否则崩溃会留下「新配置 + 旧 stem」且没有 dirty 的状态。
      this.metaSet('affixes_dirty', '1');
      setAffixes(clean);
      this.metaSet('affixes', JSON.stringify(clean));
      const total = Number(
        this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind = 'chat'").get().n
      ) || 0;
      const sel = this.db.prepare(
        "SELECT id, txt, stem FROM messages WHERE kind = 'chat' AND id > ? ORDER BY id LIMIT ?"
      );
      const upd = this.db.prepare('UPDATE messages SET stem = ? WHERE id = ?');
      const BATCH = 2000;
      let changed = 0;
      let done = 0;
      let lastId = 0;
      for (;;) {
        const rows = sel.all(lastId, BATCH);
        if (!rows.length) break;
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const r of rows) {
            const s = stemOf(r.txt);
            if (s !== r.stem) {
              upd.run(s, r.id);
              changed++;
            }
          }
          this.db.exec('COMMIT');
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
        lastId = rows[rows.length - 1].id;
        done += rows.length;
        if (typeof onProgress === 'function') onProgress({ done, total, changed });
        // 让出事件循环：采集、SSE、其他页面请求都能插进来，而不是整库冻结。
        await new Promise((resolve) => setImmediate(resolve));
      }
      this.metaSet('affixes_dirty', '0');
      return { changed, total, ...getAffixes() };
    } finally {
      this._affixBusy = false;
    }
  }

  getAffixes() {
    return getAffixes();
  }

  /** 保留策略：删除早于 N 天的弹幕；分批删，避免一条长事务把采集卡死。 */
  async prune(days) {
    const cutoff = Date.now() - days * 86400000;
    const hasFts = fts.tableExists(this.db);
    const pick = this.db.prepare('SELECT id FROM messages WHERE cst < ? ORDER BY id LIMIT 5000');
    const del = this.db.prepare('DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))');
    const delFts = hasFts
      ? this.db.prepare('DELETE FROM fts_bg WHERE rowid IN (SELECT value FROM json_each(?))')
      : null;
    const mergesOff = hasFts ? fts.disableMerge(this.db) : false;
    let removed = 0;
    try {
      for (;;) {
        const ids = pick.all(cutoff).map((x) => Number(x.id));
        if (!ids.length) break;
        const json = JSON.stringify(ids);
        this.exec('BEGIN IMMEDIATE');
        try {
          if (delFts) delFts.run(json);
          const n = Number(del.run(json).changes) || 0;
          this.exec('COMMIT');
          removed += n;
        } catch (err) {
          try {
            this.exec('ROLLBACK');
          } catch {
            /* 已回滚 */
          }
          throw err;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      if (mergesOff) fts.restoreMerge(this.db);
    }
    // 看点跟着弹幕一起过期，否则清完弹幕还留着一堆跳不过去的看点
    this.db.prepare('DELETE FROM highlights WHERE start_ms < ?').run(cutoff);
    // PASSIVE 不阻塞读；TRUNCATE 要求没有读者，挂机时很难满足，容易直接报 busy。
    phase(PH.CHECKPOINT_BEGIN);
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    phase(PH.CHECKPOINT_END);
    // 删掉整段数据后，全时段榜/用户搜索也必须失效；空房间的 msg_count 归零。
    this.zeroEmptyRoomCounts();
    this.invalidateUserIndex();
    this.invalidateStats();
    return removed;
  }

  /** 只把「一条弹幕都没有了」的房间计数归零；部分删除由 roomListFull 的 COUNT 覆盖。 */
  zeroEmptyRoomCounts(rids = null) {
    const list = rids && rids.length
      ? rids
      : this.db.prepare('SELECT rid FROM rooms').all().map((r) => Number(r.rid));
    const has = this.db.prepare('SELECT 1 AS ok FROM messages WHERE rid = ? LIMIT 1');
    const upd = this.db.prepare('UPDATE rooms SET msg_count = 0, last_msg_at = NULL WHERE rid = ?');
    let n = 0;
    for (const rid of list) {
      if (!has.get(Number(rid))) {
        n += Number(upd.run(Number(rid)).changes) || 0;
      }
    }
    return n;
  }

  /** 删除和 [from,to] 重叠的弹幕潮事件；中间段清理用，不重建。 */
  deleteFloodOverlap(from, to, rid = 0) {
    const where = [
      'event_start <= ?',
      'event_start + COALESCE(dur_ms,0) >= ?',
    ];
    const args = [Number(to), Number(from)];
    if (Number(rid)) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    return Number(
      this.db
        .prepare(`DELETE FROM flood_events WHERE ${where.join(' AND ')}`)
        .run(...args).changes
    ) || 0;
  }

  /** 某个区间内的条数、按天分布、房间分布；清理预览用。 */
  previewRange({ from, to, rid = 0 } = {}) {
    const f = Number(from);
    const t = Number(to);
    const r = Number(rid) || 0;
    const where = ['cst >= ?', 'cst <= ?'];
    const args = [f, t];
    if (r) {
      where.push('rid = ?');
      args.push(r);
    }
    const sqlWhere = where.join(' AND ');
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${sqlWhere}`).get(...args).n) || 0;
    const maxIdRow = this.db.prepare(`SELECT MAX(id) AS maxId FROM messages WHERE ${sqlWhere}`).get(...args);
    const maxId = maxIdRow && maxIdRow.maxId != null ? Number(maxIdRow.maxId) : 0;
    const dupes = Number(
      this.db.prepare(`SELECT COUNT(*) AS n FROM dupes WHERE ${sqlWhere}`).get(...args).n
    ) || 0;
    const highlights = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM highlights WHERE start_ms >= ? AND start_ms <= ?${r ? ' AND rid = ?' : ''}`
        )
        .get(...(r ? [f, t, r] : [f, t])).n
    ) || 0;
    const days = this.db
      .prepare(
        `SELECT date(cst / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS n
           FROM messages WHERE ${sqlWhere}
          GROUP BY day ORDER BY day`
      )
      .all(...args)
      .map((x) => ({ day: x.day, n: Number(x.n) }));
    const rooms = this.db
      .prepare(
        `SELECT rid, COUNT(*) AS n FROM messages WHERE ${sqlWhere}
          GROUP BY rid ORDER BY n DESC`
      )
      .all(...args)
      .map((x) => ({ rid: Number(x.rid), n: Number(x.n) }));
    let bytes = 0;
    try {
      if (this.path && this.path !== ':memory:' && fs.existsSync(this.path)) {
        bytes = fs.statSync(this.path).size;
        for (const ext of ['-wal', '-shm']) {
          const p = this.path + ext;
          if (fs.existsSync(p)) bytes += fs.statSync(p).size;
        }
      }
    } catch {
      /* 预览不因磁盘状态失败 */
    }
    const all = Number(this.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n) || 0;
    const sizeEstimate = all > 0 && bytes > 0 ? Math.round((bytes * total) / all) : 0;
    return { from: f, to: t, rid: r, total, maxId, dupes, highlights, days, rooms, bytes, sizeEstimate };
  }

  /**
   * 按任意区间清理。5000 条/批，批间 setImmediate；shouldStop() 可取消。
   * floodMode: 'overlap'（中间段只删重叠事件）| 'tail'（删到当前，重建）| 'none'。
   */
  async pruneRange({
    from,
    to,
    rid = 0,
    removeDupes = true,
    removeHighlights = false,
    floodMode = 'overlap',
    onProgress,
    shouldStop,
  } = {}) {
    const f = Number(from);
    const t = Number(to);
    const r = Number(rid) || 0;
    if (!Number.isFinite(f) || !Number.isFinite(t) || f > t) throw new Error('日期区间不合法');
    const where = ['cst >= ?', 'cst <= ?'];
    const args = [f, t];
    if (r) {
      where.push('rid = ?');
      args.push(r);
    }
    const sqlWhere = where.join(' AND ');
    const affected = new Set(
      this.db.prepare(`SELECT DISTINCT rid FROM messages WHERE ${sqlWhere}`).all(...args).map((x) => Number(x.rid))
    );
    const total = Number(
      this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${sqlWhere}`).get(...args).n
    ) || 0;
    // S3：messages 与 fts_bg 同事务、同一份 id 列表删除；batch 100 是为了响应性。
    const hasFts = fts.tableExists(this.db);
    const pickIds = this.db.prepare(
      `SELECT id, cst FROM messages WHERE ${sqlWhere} ORDER BY id LIMIT 100`
    );
    const delMsgs = this.db.prepare(
      'DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))'
    );
    const delFts = hasFts
      ? this.db.prepare('DELETE FROM fts_bg WHERE rowid IN (SELECT value FROM json_each(?))')
      : null;
    const mergesOff = hasFts ? fts.disableMerge(this.db) : false;
    let removed = 0;
    let removedTo = null;
    let stopped = false;
    try {
      for (;;) {
        if (typeof shouldStop === 'function' && shouldStop()) {
          stopped = true;
          break;
        }
        phase(PH.PRUNE_BATCH_BEGIN, removed);
        const batch = pickIds.all(...args);
        const ids = batch.map((x) => Number(x.id));
        let n = 0;
        if (ids.length) {
          for (const row of batch) {
            const c = Number(row.cst);
            if (removedTo == null || c > removedTo) removedTo = c;
          }
          const json = JSON.stringify(ids);
          this.db.exec('BEGIN IMMEDIATE');
          try {
            if (delFts) delFts.run(json);
            n = Number(delMsgs.run(json).changes) || 0;
            this.db.exec('COMMIT');
          } catch (err) {
            try {
              this.db.exec('ROLLBACK');
            } catch {
              /* 已回滚 */
            }
            throw err;
          }
        }
        phase(PH.PRUNE_BATCH_END);
        if (!n) break;
        removed += n;
        if (typeof onProgress === 'function') {
          onProgress({ phase: 'messages', done: removed, total });
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      // 即使中途抛错/取消也要恢复合并；进程崩溃时由启动 repairConfig 兜底。
      if (mergesOff) fts.restoreMerge(this.db);
    }
    if (typeof shouldStop === 'function' && shouldStop()) stopped = true;
    let ftsComplete = null;
    if (hasFts && !stopped) {
      const v = fts.verify(this.db);
      ftsComplete = v.complete;
      if (!v.complete) {
        this._ftsReady = false;
        console.warn(
          `[索引] prune 后 FTS 不完整 indexed=${v.indexed}/${v.messages} last=${v.lastId} max=${v.maxId}`
        );
      }
    }

    let dupesRemoved = 0;
    let highlightsRemoved = 0;
    if (!stopped && removeDupes) {
      const dupWhere = ['cst >= ?', 'cst <= ?'];
      const dupArgs = [f, t];
      if (r) {
        dupWhere.push('rid = ?');
        dupArgs.push(r);
      }
      const dupDel = this.db.prepare(
        `DELETE FROM dupes WHERE rowid IN (
           SELECT rowid FROM dupes WHERE ${dupWhere.join(' AND ')} LIMIT 5000
         )`
      );
      for (;;) {
        if (typeof shouldStop === 'function' && shouldStop()) {
          stopped = true;
          break;
        }
        const n = Number(dupDel.run(...dupArgs).changes) || 0;
        if (!n) break;
        dupesRemoved += n;
        if (typeof onProgress === 'function') onProgress({ phase: 'dupes', done: dupesRemoved });
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    if (!stopped && removeHighlights) {
      const hlWhere = ['start_ms >= ?', 'start_ms <= ?'];
      const hlArgs = [f, t];
      if (r) {
        hlWhere.push('rid = ?');
        hlArgs.push(r);
      }
      highlightsRemoved = Number(
        this.db.prepare(`DELETE FROM highlights WHERE ${hlWhere.join(' AND ')}`).run(...hlArgs).changes
      ) || 0;
    }

    // 弹幕删完后，把「整间房被删空」的计数归零，避免侧栏回退到旧 msg_count。
    const emptiedRooms = this.zeroEmptyRoomCounts([...affected]);

    let floodChanged = 0;
    if (floodMode !== 'none') {
      if (floodMode === 'tail') {
        if (stopped) {
          // 取消时只处理真正删掉的那段；不要为了已删区间做全量/长窗口重建。
          if (removed > 0) {
            floodChanged = this.deleteFloodOverlap(f, removedTo != null ? removedTo : f, r);
            console.warn(
              `[清理] 已在区间内取消，弹幕潮只清理已删区间（至 ${new Date(removedTo || f).toLocaleString('zh-CN', { hour12: false })}），` +
                '其余事件保持不动'
            );
          }
        } else {
          // 清理会删掉 f 之后的所有弹幕，先把这一段的潮事件整段清掉。
          // 正常完成时只重建最近 24 小时（活跃窗口），避免「删 90 天」变成全量重算。
          if (r) this.db.prepare('DELETE FROM flood_events WHERE event_start >= ? AND rid = ?').run(f, r);
          else this.db.prepare('DELETE FROM flood_events WHERE event_start >= ?').run(f);
          const recent = Math.max(f, Date.now() - 24 * 3600 * 1000);
          this.rebuildFloods({ since: recent, rid: r });
          floodChanged = 1;
        }
      } else {
        if (stopped) {
          if (removed > 0) floodChanged = this.deleteFloodOverlap(f, removedTo != null ? removedTo : f, r);
        } else {
          floodChanged = this.deleteFloodOverlap(f, t, r);
        }
      }
      if (typeof onProgress === 'function') onProgress({ phase: 'flood', changed: floodChanged });
    }

    phase(PH.CHECKPOINT_BEGIN);
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    phase(PH.CHECKPOINT_END);
    if (removed || dupesRemoved || highlightsRemoved) this.invalidateUserIndex();
    this.invalidateStats();
    if (typeof onProgress === 'function') {
      onProgress({ phase: 'done', done: removed, dupes: dupesRemoved, highlights: highlightsRemoved, stopped });
    }
    return {
      removed,
      stopped,
      ftsComplete,
      dupesRemoved,
      highlightsRemoved,
      emptiedRooms,
      floodChanged,
      total,
    };
  }

  // ---------------------------------------------------------------- 词条归类

  /**
   * 给历史数据补 topic / stem，并修掉「归一化为空」的旧 ntxt（旧版把它们存成空串，
   * 导致纯表情弹幕检索不到、也算不进弹幕潮）。每次最多 limit 行，由调用方循环到返回 0。
   */
  /** 只读：按主键游标取一批还没回填 topic/stem 的行；永远不会全表扫。 */
  pendingTopicRows(limit = 500, afterId = 0) {
    return this.db
      .prepare(
        "SELECT id, txt FROM messages WHERE id > ? AND kind = 'chat' AND (topic IS NULL OR stem IS NULL) ORDER BY id LIMIT ?"
      )
      .all(Number(afterId) || 0, Math.max(1, Number(limit) || 500));
  }

  /** 只读：强制重算时按主键游标遍历全部 chat 行。 */
  topicRowsAfterId(limit = 500, afterId = 0) {
    return this.db
      .prepare(
        "SELECT id, txt FROM messages WHERE id > ? AND kind = 'chat' ORDER BY id LIMIT ?"
      )
      .all(Number(afterId) || 0, Math.max(1, Number(limit) || 500));
  }

  /** 主线程写：把 worker 算好的 topic/stem/ntxt 按 200 行一个小事务写回。 */
  applyTopicRows(rows) {
    if (!rows || !rows.length) return 0;
    const upd = this.stmt('UPDATE messages SET topic = ?, stem = ?, ntxt = ? WHERE id = ?');
    const hasFts = fts.tableExists(this.db);
    const ftsLastId = hasFts ? Number(fts.metaGet(this.db, fts.LAST_ID_KEY) || 0) : 0;
    const delFts = hasFts ? this.stmt('DELETE FROM fts_bg WHERE rowid = ?') : null;
    const insFts = hasFts
      ? this.stmt('INSERT OR REPLACE INTO fts_bg(rowid, t) VALUES(?, ?)')
      : null;
    let n = 0;
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      this.exec('BEGIN IMMEDIATE');
      try {
        for (const r of chunk) {
          const ntxt = r.ntxt || '';
          upd.run(r.topic || '', r.stem || '', ntxt, r.id);
          // ntxt 变了，fts_bg 里的 bigram 也要同事务换掉；还没被索引（id > last_id）的行
          // 留给后台续建，提前插入会撞上 buildStep 的「索引超前于游标」保护。
          if (insFts && Number(r.id) <= ftsLastId) {
            delFts.run(r.id);
            insFts.run(r.id, fts.bigrams(ntxt));
          }
          n++;
        }
        this.exec('COMMIT');
      } catch (err) {
        try {
          this.exec('ROLLBACK');
        } catch (e2) {
          err.message += ` (rollback: ${e2.message})`;
        }
        throw err;
      }
    }
    return n;
  }

  backfillTopics(limit = 4000) {
    phase(PH.BACKFILL_BEGIN, limit);
    try {
      return this._backfillTopics(limit);
    } finally {
      phase(PH.BACKFILL_END);
    }
  }

  _backfillTopics(limit = 4000) {
    const rows = this.db
      .prepare(
        `SELECT id, txt FROM messages
         WHERE kind = 'chat' AND (topic IS NULL OR stem IS NULL OR ntxt = '')
         LIMIT ?`
      )
      .all(limit);
    if (!rows.length) return 0;
    const upd = this.stmt('UPDATE messages SET topic = ?, stem = ?, ntxt = ? WHERE id = ?');
    const hasFts = fts.tableExists(this.db);
    const ftsLastId = hasFts ? Number(fts.metaGet(this.db, fts.LAST_ID_KEY) || 0) : 0;
    const delFts = hasFts ? this.stmt('DELETE FROM fts_bg WHERE rowid = ?') : null;
    const insFts = hasFts
      ? this.stmt('INSERT OR REPLACE INTO fts_bg(rowid, t) VALUES(?, ?)')
      : null;
    this.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        const ntxt = keyOf(r.txt);
        upd.run(classify(r.txt || ''), stemOf(r.txt || ''), ntxt, r.id);
        if (insFts && Number(r.id) <= ftsLastId) {
          delFts.run(r.id);
          insFts.run(r.id, fts.bigrams(ntxt));
        }
      }
      this.exec('COMMIT');
    } catch (err) {
      try {
        this.exec('ROLLBACK');
      } catch (e2) {
        err.message += ` (rollback: ${e2.message})`;
      }
      throw err;
    }
    return rows.length;
  }

  /** 全站（或某房间）的类别分布 */
  topicStats({ rid = 0, from = 0, to = 0 } = {}) {
    const where = ["kind = 'chat'"];
    const args = [];
    if (rid) {
      where.push('rid = ?');
      args.push(Number(rid));
    }
    if (from) {
      where.push('cst >= ?');
      args.push(Number(from));
    }
    if (to) {
      where.push('cst <= ?');
      args.push(Number(to));
    }
    return this.db
      .prepare(
        `SELECT COALESCE(topic, 'chat') AS topic, COUNT(*) AS n
         FROM messages WHERE ${where.join(' AND ')}
         GROUP BY topic ORDER BY n DESC`
      )
      .all(...args);
  }

  /** 某个用户的类别偏好 */
  userTopics(uid) {
    return this.db
      .prepare(
        `SELECT COALESCE(topic, 'chat') AS topic, COUNT(*) AS n
         FROM messages WHERE uid = ? AND kind = 'chat'
         GROUP BY topic ORDER BY n DESC`
      )
      .all(String(uid));
  }

  /** 首创者：这句话最早出现在哪个房间、谁最先说的 */
  origin(ntxt, { rid = 0 } = {}) {
    const w = ["ntxt = ?", "kind = 'chat'"];
    const args = [String(ntxt)];
    if (rid) {
      w.push('rid = ?');
      args.push(Number(rid));
    }
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT uid) AS u, MIN(cst) AS f, MAX(cst) AS l FROM messages WHERE ${w.join(' AND ')}`)
      .get(...args);
    const first = this.db
      .prepare(`SELECT rid, room_name, uid, nn, txt, cst, source FROM messages WHERE ${w.join(' AND ')} ORDER BY cst ASC, id ASC LIMIT 1`)
      .get(...args);
    const rooms = this.db
      .prepare(
        `SELECT rid, room_name, MIN(cst) AS f, MAX(cst) AS l, COUNT(*) AS c, COUNT(DISTINCT uid) AS u
         FROM messages WHERE ${w.join(' AND ')}
         GROUP BY rid ORDER BY f ASC`
      )
      .all(...args);
    const senders = this.db
      .prepare(
        `SELECT uid, MAX(nn) AS nn, COUNT(*) AS n, MIN(cst) AS f, MAX(cst) AS l
         FROM messages WHERE ${w.join(' AND ')}
         GROUP BY uid ORDER BY n DESC LIMIT 10`
      )
      .all(...args);
    return { total: total ? total.n : 0, users: total ? total.u : 0, first, rooms, senders };
  }

  /** 首发查询：按 stem 聚合，返回这句话在本房间的最早一条 + 复读次数 + 相关潮次数 */
  originOf(phraseOrStem, { rid = 0, by = 'stem' } = {}) {
    const col = by === 'ntxt' ? 'ntxt' : 'stem';
    // 单字、表情、纯符号都要能查——它们的 stem 可能是空串，退回原文键
    const val = by === 'ntxt' ? keyOf(phraseOrStem) : stemOf(phraseOrStem);
    if (!val) return null;
    const w = [`${col} = ?`, "kind = 'chat'"];
    const args = [val];
    if (rid) {
      w.push('rid = ?');
      args.push(Number(rid));
    }
    const agg = this.db
      .prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT uid) AS u FROM messages WHERE ${w.join(' AND ')}`)
      .get(...args);
    const first = this.db
      .prepare(
        `SELECT rid, room_name, uid, nn, txt, cst, source FROM messages
         WHERE ${w.join(' AND ')} ORDER BY cst ASC, id ASC LIMIT 1`
      )
      .get(...args);
    const rooms = this.db
      .prepare(
        `SELECT rid, room_name, COUNT(*) AS c, MIN(cst) AS f FROM messages
         WHERE ${w.join(' AND ')} GROUP BY rid ORDER BY f ASC`
      )
      .all(...args);
    const floods = rid
      ? this.db.prepare('SELECT COUNT(*) AS n FROM flood_events WHERE rid = ? AND stem = ?').get(Number(rid), val)
      : this.db.prepare('SELECT COUNT(*) AS n FROM flood_events WHERE stem = ?').get(val);
    return {
      phrase: val,
      total: agg ? Number(agg.n) : 0,
      users: agg ? Number(agg.u) : 0,
      plusOne: agg ? Math.max(0, Number(agg.n) - 1) : 0,
      floods: floods ? Number(floods.n) : 0,
      first: first || null,
      rooms,
    };
  }

  /** 跟风度：这个用户的发言里，有多少条落在弹幕潮窗口内（用事件表 join，一次算完） */
  userFloodShare(uid) {
    return this.floodShare(uid);
  }
}

module.exports = { Store, DB_PATH, DATA_DIR, SEARCH_HITS_CAP };
