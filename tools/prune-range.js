'use strict';

/**
 * 停服后按日期清理弹幕的 CLI。
 *
 * 只在服务停止、没有第二个实例、没有未结束读事务时使用。在线清理会被
 * checkpoint/长读事务拖垮，这里刻意不做 Web、不做维护模式。
 *
 * 退出码：0 成功；2 有服务/读者拒跑；3 WAL 峰值中止；4 参数错误；1 其他。
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { Store } = require('../server/db');
const fts = require('../server/fts');

const ROOT = path.join(__dirname, '..');
const LIVE_DB = path.join(ROOT, 'dist', '弹幕雷达-便携版', 'data', 'danmaku.db');
const WAL_LIMIT = 200 * 1024 * 1024;
const BATCH = 5000;
const PORTS = [7788, 7799, ...Array.from({ length: 11 }, (_, i) => 7800 + i)];

class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

let JSON_MODE = false;
function info(...args) {
  if (JSON_MODE) console.error(...args);
  else console.log(...args);
}
function fail(code, message) {
  throw new CliError(code, message);
}
function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)}GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)}MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KiB`;
  return `${n}B`;
}
function fmtMs(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${n}ms`;
}
function dayStart(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) fail(4, `日期格式应为 YYYY-MM-DD：${s}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(y, mo - 1, d, 0, 0, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
    fail(4, `日期不存在：${s}`);
  }
  return dt.getTime();
}
function nextDay(ms) {
  const d = new Date(ms);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}
function walBytes(dbPath) {
  try {
    return fs.statSync(dbPath + '-wal').size;
  } catch {
    return 0;
  }
}
function sqlString(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}
function stamp() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function localTime(ms) {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function parseArgs(argv) {
  const opts = {
    from: '',
    to: '',
    rid: 0,
    db: process.env.DANMU_DB ? path.resolve(process.env.DANMU_DB) : LIVE_DB,
    backup: false,
    noBackup: false,
    vacuum: false,
    highlights: false,
    dupes: true,
    dryRun: false,
    yes: false,
    json: false,
    allowLive: false,
    help: false,
  };
  const needValue = new Set(['--from', '--to', '--rid', '--db']);
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let value = '';
    if (a.includes('=')) [a, value] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)];
    if (needValue.has(a) && !value) {
      value = argv[++i];
      if (value == null) fail(4, `${a} 缺少值`);
    }
    switch (a) {
      case '--from': opts.from = value; break;
      case '--to': opts.to = value; break;
      case '--rid': opts.rid = Number(value); break;
      case '--db': opts.db = path.resolve(value); break;
      case '--backup': opts.backup = true; break;
      case '--no-backup': opts.noBackup = true; break;
      case '--vacuum': opts.vacuum = true; break;
      case '--highlights': opts.highlights = true; break;
      case '--no-dupes': opts.dupes = false; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--yes': opts.yes = true; break;
      case '--json': opts.json = true; break;
      case '--allow-live-service': opts.allowLive = true; break;
      case '--help': case '-h': opts.help = true; break;
      default: fail(4, `未知参数：${a}`);
    }
  }
  if (opts.help) return opts;
  if (!opts.from || !opts.to) fail(4, '必须给 --from 和 --to（YYYY-MM-DD，含首尾）');
  if (opts.rid && (!Number.isInteger(opts.rid) || opts.rid <= 0)) fail(4, '--rid 必须是正整数');
  return opts;
}

function help() {
  console.log(`停服后按日期清理弹幕（v1 CLI，不接入 Web）

用法：
  node tools\\prune-range.js --from 2026-11-01 --to 2026-11-07 [选项]

必填：
  --from YYYY-MM-DD      起始日（含）
  --to   YYYY-MM-DD      结束日（含）

选项：
  --rid N                只清一个房间；默认全部房间
  --db PATH              默认 $DANMU_DB，否则 dist\\弹幕雷达-便携版\\data\\danmaku.db
  --backup               删除前 VACUUM INTO 到 .dbbackup\\<stamp>\\danmaku.db
  --no-backup            明确不做备份；对 live 库非 dry-run 必须二选一
  --highlights           同时按 start_ms 删区间内的看点（默认保留）
  --no-dupes             不删 dupes（默认删）
  --vacuum               删除并 TRUNCATE 成功后 VACUUM
  --dry-run              只预览 + preflight，不删除、不备份
  --yes                  非 dry-run 必须显式确认
  --json                 最终结果输出 JSON（过程日志走 stderr）
  --allow-live-service   只用于 --db 指向副本时跳过 7788/7799 检查；指向 live 库会被拒绝

删除语义：
  messages        必删，按 [from, to 次日) + 可选 rid，5000/批
  dupes           默认删，同区间/同 rid
  highlights      默认保留；--highlights 才删
  flood_events    区间重叠事件删；删到最近 1 小时则清区间后重建
  rooms.msg_count 只把删空的房间归零，并清 last_msg_at
  VACUUM          仅 --vacuum，且必须在 TRUNCATE 成功后

退出码：
  0 成功；2 有服务/读者拒跑；3 WAL 峰值中止；4 参数错误；1 其他

注意：
  - 尾部模式只删 event_start >= from 的事件；起点之前跨过 from 的事件不重建，
    影响很小，但会保留一点已删消息的统计。
  - 退出码 3 表示删除到一半被 WAL 峰值中止，已删部分不会回滚；建议配合 --backup。
`);
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch {}
      resolve(v);
    };
    s.setTimeout(300);
    s.on('connect', () => finish(true));
    s.on('error', () => finish(false));
    s.on('timeout', () => finish(false));
  });
}
async function openPorts() {
  const out = [];
  for (const p of PORTS) if (await portOpen(p)) out.push(p);
  return out;
}
function nodeProcesses() {
  try {
    const cmd = "$p=@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Select-Object ProcessId,CreationDate,CommandLine); if($p.Count -eq 0){'[]'}else{$p|ConvertTo-Json -Compress}";
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    }).trim();
    if (!raw) return [];
    const data = JSON.parse(raw);
    return (Array.isArray(data) ? data : [data]).filter(Boolean);
  } catch (e) {
    info(`[警告] 读取 node 进程失败：${e.message}`);
    return [];
  }
}
function printNodeProcesses(list) {
  if (!list.length) {
    info('node 进程：无');
    return;
  }
  info('node 进程（全部；无法从命令行判断 DANMU_DB，所以只要疑似服务就拒跑）：');
  for (const p of list) {
    const cmd = String(p.CommandLine || '').replace(/\s+/g, ' ');
    const server = /server[\\/]index\.js/i.test(cmd);
    info(`  ${server ? '[服务]' : '[其他]'} PID=${p.ProcessId} 启动=${p.CreationDate || '?'} ${cmd}`);
  }
}

async function checkStop(opts, dbPath) {
  const sameLive = path.resolve(dbPath).toLowerCase() === path.resolve(LIVE_DB).toLowerCase();
  if (opts.allowLive && sameLive) {
    fail(4, '--allow-live-service 不允许指向默认 live 库；它只用于副本测试');
  }
  const ports = await openPorts();
  const procs = nodeProcesses();
  printNodeProcesses(procs);
  info(`监听端口：${ports.length ? ports.join(', ') : '无'}`);
  const servers = procs.filter((p) => /server[\\/]index\.js/i.test(String(p.CommandLine || '')));
  if (!opts.allowLive) {
    if (ports.length) fail(2, `端口仍在监听：${ports.join(', ')}；先停掉服务（7788/7799/7800-7810）`);
    if (servers.length) fail(2, '仍有 node server\\index.js 进程；先停掉；无法从命令行确认它没开目标库');
  } else {
    info('[警告] 已跳过 live 服务检查；只有 --db 指向副本时才能这样用。');
  }
}

function preflight(db, dbPath, label) {
  const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const busy = Number(r.busy) || 0;
  const log = Number(r.log) || 0;
  const checkpointed = Number(r.checkpointed) || 0;
  const wal = walBytes(dbPath);
  const ok = busy === 0 && checkpointed === log && wal < 1024 * 1024;
  info(`[preflight] ${label} busy=${busy} log=${log} checkpointed=${checkpointed} WAL=${fmtBytes(wal)} ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) {
    fail(2, `${label} 未通过：要求 busy=0、checkpointed=log、WAL<1MB；有 reader 或未回收全`);
  }
  return { busy, log, checkpointed, wal };
}

function preview(store, db, dbPath, from, to, rid) {
  const p = store.previewRange({ from, to, rid });
  const where = ['event_start <= ?', 'event_start + COALESCE(dur_ms,0) >= ?'];
  const args = [to, from];
  if (rid) { where.push('rid = ?'); args.push(rid); }
  const flood = Number(db.prepare(`SELECT COUNT(*) AS n FROM flood_events WHERE ${where.join(' AND ')}`).get(...args).n) || 0;
  return { ...p, flood };
}

function makeBackup(db, dbPath) {
  const dir = path.join(ROOT, '.dbbackup', stamp());
  fs.mkdirSync(dir, { recursive: true });
  let dest = path.join(dir, 'danmaku.db');
  if (fs.existsSync(dest)) dest = path.join(dir, `danmaku-${Date.now()}.db`);
  try {
    const st = fs.statfsSync(path.dirname(dbPath));
    const free = Number(st.bavail) * Number(st.bsize);
    const need = (fs.statSync(dbPath).size + walBytes(dbPath)) * 1.2;
    if (free < need) {
      fail(2, `磁盘余量不足：free=${fmtBytes(free)} need≈${fmtBytes(need)}`);
    }
  } catch (e) {
    if (e instanceof CliError) throw e;
    info(`[警告] 无法检查磁盘余量：${e.message}`);
  }
  const t = Date.now();
  db.exec(`VACUUM INTO ${sqlString(dest)}`);
  const bytes = fs.statSync(dest).size;
  info(`[backup] ${dest} ${fmtBytes(bytes)} ${fmtMs(Date.now() - t)}`);
  return { path: dest, bytes, ms: Date.now() - t };
}

async function batchDelete(db, dbPath, sql, args, label, stats, batchFn = null) {
  const del = batchFn ? null : db.prepare(sql);
  for (;;) {
    const n = Number((batchFn ? batchFn() : del.run(...args).changes)) || 0;
    if (!n) break;
    stats.removed += n;
    stats.batches += 1;
    const w = walBytes(dbPath);
    stats.walPeak = Math.max(stats.walPeak, w);
    if (stats.batches % 10 === 0) info(`  [${label}] 已删 ${stats.removed}`);
    if (w > WAL_LIMIT) {
      try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } catch {}
      throw new CliError(3, `WAL 超过 ${fmtBytes(WAL_LIMIT)}：${fmtBytes(w)}；已删 ${stats.removed} 条`);
    }
    if (stats.batches % 5 === 0) {
      const c = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      const busy = Number(c.busy) || 0;
      const log = Number(c.log) || 0;
      const ck = Number(c.checkpointed) || 0;
      info(`  [检查] ${label} busy=${busy} log=${log} checkpointed=${ck} WAL=${fmtBytes(w)}`);
      if (busy !== 0 || ck < log) {
        throw new CliError(2, `${label} 运行中出现读者：busy=${busy} checkpointed=${ck}<log=${log}；已删 ${stats.removed} 条`);
      }
    }
    if (stats.batches % 10 === 0) {
      const ports = await openPorts();
      if (ports.length && !stats.allowLive) {
        throw new CliError(2, `删除中出现监听端口 ${ports.join(', ')}；已删 ${stats.removed} 条`);
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  JSON_MODE = opts.json;
  if (opts.help) { help(); return; }
  if (opts.backup && opts.noBackup) fail(4, '--backup 与 --no-backup 不能同时给');
  if (opts.allowLive && opts.backup) {
    fail(4, '--allow-live-service 与 --backup 互斥：副本不需要再备份，live 服务在跑时也不要 VACUUM INTO');
  }

  const dbPath = path.resolve(opts.db);
  info(`[配置] DB=${dbPath}`);
  if (!fs.existsSync(dbPath)) fail(4, `数据库不存在：${dbPath}`);
  const from = dayStart(opts.from);
  const toExclusive = nextDay(dayStart(opts.to));
  const to = toExclusive - 1;
  if (from > to) fail(4, '起始日晚于结束日');
  if (!opts.dryRun && !opts.yes) fail(4, '非 dry-run 必须加 --yes；先用 --dry-run 看预览');
  info(`[配置] 区间 ${localTime(from)} → ${localTime(to)}（含首尾），rid=${opts.rid || '全部'}`);
  info(`[配置] dupes=${opts.dupes ? '删' : '保留'} highlights=${opts.highlights ? '删' : '保留'} backup=${opts.backup ? '是' : '否'} vacuum=${opts.vacuum ? '是' : '否'}`);

  await checkStop(opts, dbPath);

  const store = new Store(dbPath);
  const db = store.db;
  const result = {
    db: dbPath,
    from,
    to,
    rid: opts.rid || 0,
    dryRun: opts.dryRun,
    options: { dupes: opts.dupes, highlights: opts.highlights, backup: opts.backup, vacuum: opts.vacuum },
    preview: null,
    preflightBefore: null,
    backup: null,
    preflightAfter: null,
    removed: { messages: 0, dupes: 0, highlights: 0 },
    emptiedRooms: 0,
    floodMode: '',
    floodChanged: 0,
    walPeak: 0,
    final: null,
    vacuumMs: 0,
    wallMs: 0,
  };
  const t0 = Date.now();
  try {
    const p = preview(store, db, dbPath, from, to, opts.rid);
    result.preview = p;
    info(`[预览] messages=${p.total} dupes=${p.dupes} highlights=${p.highlights} flood=${p.flood} 天数=${p.days.length} 体积≈${fmtBytes(p.sizeEstimate)}`);
    for (const d of p.days) info(`  ${d.day}  ${d.n}`);
    if (opts.rid) info(`[预览] 房间 ${opts.rid}`);

    const isLive = path.resolve(dbPath).toLowerCase() === path.resolve(LIVE_DB).toLowerCase();
    if (!opts.dryRun && isLive) {
      if (!opts.backup && !opts.noBackup) {
        fail(4, '对 live 库非 dry-run 必须加 --backup，或显式 --no-backup');
      }
      if (!opts.backup && p.total > 50000) {
        fail(4, `live 库本次要删 ${p.total} 条（>5 万），必须 --backup`);
      }
    }

    if (opts.dryRun) {
      result.preflightBefore = preflight(db, dbPath, 'preflight');
      result.final = result.preflightBefore;
      info('[dry-run] 不删除、不备份；以上为预览和 preflight 结果。');
      if (JSON_MODE) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      return;
    }

    if (opts.backup) result.backup = makeBackup(db, dbPath);
    else info('[警告] 未备份；真实清理建议加 --backup');

    result.preflightBefore = preflight(db, dbPath, 'preflight');
    result.preflightAfter = result.preflightBefore;

    const affected = new Set(
      db.prepare(`SELECT DISTINCT rid FROM messages WHERE cst >= ? AND cst <= ?${opts.rid ? ' AND rid = ?' : ''}`)
        .all(...(opts.rid ? [from, to, opts.rid] : [from, to]))
        .map((x) => Number(x.rid))
    );
    const stats = { removed: 0, batches: 0, walPeak: walBytes(dbPath), allowLive: opts.allowLive };
    const where = ['cst >= ?', 'cst <= ?'];
    const args = [from, to];
    if (opts.rid) { where.push('rid = ?'); args.push(opts.rid); }
    const hasFts = Boolean(
      db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'fts_bg'").get()
    );
    const pick = db.prepare(`SELECT id FROM messages WHERE ${where.join(' AND ')} ORDER BY id LIMIT ${BATCH}`);
    const delMsgs = db.prepare('DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))');
    const delFts = hasFts
      ? db.prepare('DELETE FROM fts_bg WHERE rowid IN (SELECT value FROM json_each(?))')
      : null;
    const mergesOff = hasFts ? fts.disableMerge(db) : false;
    try {
      await batchDelete(db, dbPath, null, [], 'messages', stats, () => {
        const ids = pick.all(...args).map((x) => Number(x.id));
        if (!ids.length) return 0;
        const json = JSON.stringify(ids);
        db.exec('BEGIN IMMEDIATE');
        try {
          if (delFts) delFts.run(json);
          const n = Number(delMsgs.run(json).changes) || 0;
          db.exec('COMMIT');
          return n;
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {}
          throw err;
        }
      });
    } finally {
      if (mergesOff) fts.restoreMerge(db);
    }
    result.removed.messages = stats.removed;
    result.walPeak = stats.walPeak;

    if (opts.dupes && !opts.dryRun) {
      const dWhere = ['cst >= ?', 'cst <= ?'];
      const dArgs = [from, to];
      if (opts.rid) { dWhere.push('rid = ?'); dArgs.push(opts.rid); }
      const ds = { removed: 0, batches: 0, walPeak: result.walPeak, allowLive: opts.allowLive };
      await batchDelete(
        db,
        dbPath,
        `DELETE FROM dupes WHERE rowid IN (SELECT rowid FROM dupes WHERE ${dWhere.join(' AND ')} LIMIT ${BATCH})`,
        dArgs,
        'dupes',
        ds
      );
      result.removed.dupes = ds.removed;
      result.walPeak = Math.max(result.walPeak, ds.walPeak);
    }

    if (opts.highlights) {
      const hWhere = ['start_ms >= ?', 'start_ms <= ?'];
      const hArgs = [from, to];
      if (opts.rid) { hWhere.push('rid = ?'); hArgs.push(opts.rid); }
      result.removed.highlights = Number(
        db.prepare(`DELETE FROM highlights WHERE ${hWhere.join(' AND ')}`).run(...hArgs).changes
      ) || 0;
    }

    result.emptiedRooms = store.zeroEmptyRoomCounts([...affected]);

    const tail = to >= Date.now() - 3600000;
    result.floodMode = tail ? 'tail' : 'overlap';
    if (tail) {
      if (opts.rid) db.prepare('DELETE FROM flood_events WHERE event_start >= ? AND rid = ?').run(from, opts.rid);
      else db.prepare('DELETE FROM flood_events WHERE event_start >= ?').run(from);
      const since = Math.max(from, Date.now() - 24 * 3600 * 1000);
      store.rebuildFloods({ since, rid: opts.rid });
      result.floodChanged = 1;
    } else {
      result.floodChanged = store.deleteFloodOverlap(from, to, opts.rid);
    }
    info(`[flood] mode=${result.floodMode} changed=${result.floodChanged}`);

    result.preflightAfter = preflight(db, dbPath, 'final');

    if (opts.vacuum) {
      try {
        const st = fs.statfsSync(path.dirname(dbPath));
        const free = Number(st.bavail) * Number(st.bsize);
        const need = fs.statSync(dbPath).size * 2;
        if (free < need) fail(2, `VACUUM 余量不足：free=${fmtBytes(free)} need≈${fmtBytes(need)}`);
      } catch (e) {
        if (e instanceof CliError) throw e;
        info(`[警告] 无法检查 VACUUM 余量：${e.message}`);
      }
      const t = Date.now();
      db.exec('VACUUM');
      result.vacuumMs = Date.now() - t;
      info(`[vacuum] ${fmtMs(result.vacuumMs)}`);
      result.final = preflight(db, dbPath, 'after-vacuum');
    } else {
      result.final = result.preflightAfter;
    }
    result.wallMs = Date.now() - t0;
    info(`[完成] messages=${result.removed.messages} dupes=${result.removed.dupes} highlights=${result.removed.highlights} 空房间=${result.emptiedRooms} WAL峰值=${fmtBytes(result.walPeak)} 墙钟=${fmtMs(result.wallMs)}`);
  } finally {
    try { db.close(); } catch {}
  }
  if (JSON_MODE) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch((e) => {
  info(`[失败] ${e.message || e}`);
  process.exit(e instanceof CliError ? e.code : 1);
});
