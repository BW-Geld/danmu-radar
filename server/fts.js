'use strict';

/**
 * 0.7.0 S1：bigram FTS5 地基。
 *
 * - 表 `fts_bg`：contentless_delete=1 + detail=full + columnsize=1。
 *   contentless 不复制原文；detail=full 才能用 phrase 做“子串”精确匹配；
 *   columnsize=1 是为了 `fts_bg_docsize` 可数，同时它是 contentless_delete 的硬要求
 *   （和 columnsize=0 互斥）。
 * - 增量构建按 `messages.id` 游标，进度写在 `meta.fts_bg_last_id`；每批 5000 行一个事务，
 *   进程被杀后重跑会从上次提交的 id 继续。
 * - `repairConfig`：contentless_delete 的 automerge/deletemerge 会持久化在
 *   `fts_bg_config`；prune 崩溃时可能停在 0，启动时必须恢复默认。
 */

const TABLE = 'fts_bg';
const LAST_ID_KEY = 'fts_bg_last_id';
const DEFAULTS = { automerge: 4, deletemerge: 10 };

/** 连续两个字符一个 token；单字/空串没有 token。 */
function bigrams(text) {
  const s = String(text == null ? '' : text);
  if (s.length < 2) return '';
  const out = [];
  for (let i = 0; i + 1 < s.length; i++) out.push(s.slice(i, i + 2));
  return out.join(' ');
}

/** FTS5 phrase 表达式；没有 bigram 时返回 ''，调用方走旧路径。 */
function phrase(text) {
  const s = String(text == null ? '' : text);
  if (s.length < 2) return '';
  const toks = [];
  for (let i = 0; i + 1 < s.length; i++) toks.push(s.slice(i, i + 2));
  return '"' + toks.join(' ') + '"';
}

/** 有没有可被 unicode61 收进索引的字符；纯标点/emoji 必须回退旧路径。 */
function hasToken(text) {
  return /[\p{L}\p{N}]/u.test(String(text == null ? '' : text));
}

/**
 * 把所有词拼成一条 FTS5 OR 表达式（"a b" OR "c d" …）。
 * 任何一词无法切 bigram（单字/纯标点）就返回 ''，调用方整条回退旧路径。
 */
function matchExpr(terms) {
  const parts = [];
  for (const t of terms || []) {
    if (!hasToken(t)) return '';
    const p = phrase(t);
    if (!p) return '';
    parts.push(p);
  }
  return parts.length ? parts.join(' OR ') : '';
}

function tableExists(db) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE);
  } catch {
    return false;
  }
}

function configExists(db) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(`${TABLE}_config`);
  } catch {
    return false;
  }
}

function ensure(db) {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${TABLE} USING fts5(` +
      `t, content='', contentless_delete=1, detail=full, columnsize=1)`
  );
}

function docCount(db) {
  if (!tableExists(db)) return 0;
  try {
    return Number(db.prepare(`SELECT COUNT(*) c FROM ${TABLE}_docsize`).get().c);
  } catch {
    return -1;
  }
}

function metaGet(db, key) {
  try {
    const row = db.prepare('SELECT v FROM meta WHERE k=?').get(key);
    return row ? String(row.v) : null;
  } catch {
    return null;
  }
}

function metaSet(db, key, value) {
  db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(
    key,
    String(value)
  );
}

/**
 * 把被 prune 崩溃留在 0 的 automerge/deletemerge 恢复默认。
 * 只在表存在时碰它；返回实际恢复的键，方便启动日志。
 */
function repairConfig(db) {
  if (!configExists(db)) return [];
  const fixed = [];
  for (const [k, want] of Object.entries(DEFAULTS)) {
    const row = db.prepare(`SELECT v FROM ${TABLE}_config WHERE k=?`).get(k);
    if (!row) continue;
    if (Number(row.v) === 0) {
      // FTS5 的 config 表不接受绑定参数，只能内联；k/want 都来自固定常量。
      db.exec(`INSERT INTO ${TABLE}(${TABLE}, rank) VALUES('${k}', ${Number(want)})`);
      fixed.push(`${k}=${want}`);
    }
  }
  if (fixed.length) console.log(`[索引] 恢复 ${fixed.join(' ')}`);
  return fixed;
}

/** prune 期间关闭 FTS 自动合并；关闭后写入/删除会变快，但 WAL 会涨。 */
function disableMerge(db) {
  if (!configExists(db)) return false;
  db.exec(`INSERT INTO ${TABLE}(${TABLE}, rank) VALUES('automerge', 0)`);
  db.exec(`INSERT INTO ${TABLE}(${TABLE}, rank) VALUES('deletemerge', 0)`);
  return true;
}

function restoreMerge(db) {
  if (!configExists(db)) return false;
  db.exec(`INSERT INTO ${TABLE}(${TABLE}, rank) VALUES('automerge', ${DEFAULTS.automerge})`);
  db.exec(`INSERT INTO ${TABLE}(${TABLE}, rank) VALUES('deletemerge', ${DEFAULTS.deletemerge})`);
  return true;
}

/** 按 rowid 批量删 FTS；ids 只取一次，和 messages 删除共用同一份 JSON。 */
function deleteIds(db, ids) {
  if (!tableExists(db) || !ids || !ids.length) return 0;
  return (
    Number(
      db
        .prepare(`DELETE FROM ${TABLE} WHERE rowid IN (SELECT value FROM json_each(?))`)
        .run(JSON.stringify(ids)).changes
    ) || 0
  );
}

/**
 * 构建一批。返回 { rows, done, lastId, ms }。
 * 调用方负责在批与批之间让出事件循环（setImmediate）。
 */
function buildStep(db, { batch = 5000 } = {}) {
  const started = Date.now();
  const last = Number(metaGet(db, LAST_ID_KEY) || 0);
  // docsize 按 rowid 覆盖、倒排索引追加词项：索引比游标还新时继续插会重复叠词项。
  const docMax = Number(db.prepare(`SELECT COALESCE(MAX(rowid),0) m FROM ${TABLE}_docsize`).get().m);
  if (docMax > last) {
    throw new Error(
      `索引超前于游标（docMax=${docMax} last=${last}），继续插入会产生重复词项，请 --rebuild`
    );
  }
  const rows = db
    .prepare('SELECT id, ntxt FROM messages WHERE id > ? ORDER BY id LIMIT ?')
    .all(last, batch);
  if (!rows.length) return { rows: 0, done: true, lastId: last, ms: 0 };

  const ins = db.prepare(`INSERT OR REPLACE INTO ${TABLE}(rowid, t) VALUES(?, ?)`);
  let committed = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rows) ins.run(Number(r.id), bigrams(r.ntxt));
    metaSet(db, LAST_ID_KEY, rows[rows.length - 1].id);
    db.exec('COMMIT');
    committed = true;
  } catch (err) {
    if (!committed) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 已经回滚 */
      }
    }
    throw err;
  }
  return {
    rows: rows.length,
    done: rows.length < batch,
    lastId: Number(rows[rows.length - 1].id),
    ms: Date.now() - started,
  };
}

function integrityCheck(db) {
  if (!tableExists(db)) throw new Error('fts_bg 不存在');
  db.exec(`INSERT INTO ${TABLE}(${TABLE}) VALUES('integrity-check')`);
}

/** 校验：总行数相等 + last_id 之后没有漏行 + docsize 等于 last_id 之前的行数。 */
function verify(db) {
  const table = tableExists(db);
  const messages = Number(db.prepare('SELECT COUNT(*) c FROM messages').get().c);
  const indexed = docCount(db);
  let lastId = 0;
  let maxId = 0;
  let expected = 0;
  try {
    lastId = Number(metaGet(db, LAST_ID_KEY) || 0);
    maxId = Number(db.prepare('SELECT COALESCE(MAX(id),0) c FROM messages').get().c);
    expected = lastId > 0 ? Number(db.prepare('SELECT COUNT(*) c FROM messages WHERE id<=?').get(lastId).c) : 0;
  } catch {
    /* 空库还没有 meta/messages 时按不完整处理 */
  }
  // 表不存在时 docCount 返回 0，空的 messages 会让下面的等式全部成立；
  // 必须单列条件，否则空库会被判成「已就绪」。
  const complete =
    table && maxId <= lastId && indexed >= 0 && indexed === expected && expected === messages;
  const orphans = Math.max(0, indexed - expected);
  // lag 只表示 last_id 之后还有没索引的新行，判不出「中间缺行」；
  // 完备性必须看 indexed === expected === messages。
  const lag = Math.max(0, messages - expected);
  return {
    messages,
    indexed,
    lastId,
    maxId,
    expected,
    table,
    orphans,
    lag,
    complete,
    ok: table && messages === indexed && complete,
  };
}

module.exports = {
  TABLE,
  LAST_ID_KEY,
  bigrams,
  phrase,
  hasToken,
  matchExpr,
  ensure,
  tableExists,
  docCount,
  repairConfig,
  disableMerge,
  restoreMerge,
  deleteIds,
  buildStep,
  integrityCheck,
  verify,
  metaGet,
  metaSet,
};
