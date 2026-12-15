'use strict';

/**
 * 0.7.0 S1：在指定库上构建 bigram FTS（可断点续）。
 *
 * 用法：
 *   node tools\fts-build.js --db <库路径> [--batch 5000] [--max-rows N] [--verify-only] [--rebuild]
 *
 * 重建流程：停服 → `--rebuild` → 起服。工具会写同目录 `stopped.flag`，
 * 防止看门狗在重建期间把服务拉起来（重建超过 2 分钟时必需）。
 *
 * 例：
 *   node tools\fts-build.js --db .tmp\s1-fts.db --max-rows 1000000
 *   node tools\fts-build.js --db .tmp\s1-fts.db
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const fts = require('../server/fts');

let rebuildFlag = null;

/**
 * 停服检测：SQLite 打开库时 db/-wal/-shm 不带 FILE_SHARE_DELETE，
 * 还有进程连着这几个文件时 rename 会报 EBUSY。比 BEGIN IMMEDIATE 可靠——
 * WAL 下空闲的服务不持写锁，BEGIN IMMEDIATE 会误判成「没在跑」。
 */
function assertNoService(dbPath) {
  const shm = `${dbPath}-shm`;
  if (!fs.existsSync(shm)) return;
  const probe = `${shm}.probe-${process.pid}`;
  try {
    fs.renameSync(shm, probe);
    fs.renameSync(probe, shm);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
      console.error('检测到数据库正在被服务使用（-shm 被占用），请先停止 7788 再重建。');
      process.exit(2);
    }
    throw err;
  }
}

function assertNoWriter(db) {
  // 次要闸门：服务正在写事务里时拿不到写锁。拿不到就停。
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
  } catch {
    console.error('检测到服务正在写入该库，请先停止 7788 再重建。');
    process.exit(2);
  }
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

// 抽样对拍用的词表：都是 ≥2 字的词，bigram 索引与 instr 应当逐词相等。
const PARITY_TERMS = [
  '哈哈', '主播', '为本场', '芜湖', '太真实了', '不打了', '真的假的', '笑死',
  '牛逼', '房管', '封了', '下播', '开播', '抽奖', '关注', '不知道', '可以',
  '玩机器', '弹幕', '直播间',
];

/**
 * 逐词比 FTS 命中行数与 instr 命中行数。
 * complete:true 只证明行数对得上，词项脏时这里会不等。
 */
function parityCheck(db, n) {
  const terms = PARITY_TERMS.slice(0, Math.max(1, Math.min(n, PARITY_TERMS.length)));
  const ftsStmt = db.prepare(
    'SELECT COUNT(*) c FROM messages WHERE id IN (SELECT rowid FROM fts_bg WHERE fts_bg MATCH ?)'
  );
  const instrStmt = db.prepare('SELECT COUNT(*) c FROM messages WHERE instr(ntxt, ?) > 0');
  const rows = [];
  const mismatches = [];
  for (const term of terms) {
    // 必须走与检索相同的 bigram phrase（"为本 本场"），否则 3 字词会被
    // FTS5 按单字查询，永远 0 命中。
    const f = Number(ftsStmt.get(fts.phrase(term)).c);
    const instr = Number(instrStmt.get(term).c);
    const ok = f === instr;
    rows.push({ term, fts: f, instr, ok });
    if (!ok) mismatches.push({ term, fts: f, instr });
  }
  return { ok: mismatches.length === 0, checked: terms.length, mismatches, rows };
}

async function main() {
  const dbPath = arg('db', null);
  if (!dbPath || dbPath === true) {
    console.error('缺少 --db <库路径>');
    process.exit(2);
  }
  const batch = Number(arg('batch', 5000));
  const maxRows = Number(arg('max-rows', 0)) || 0;
  const verifyOnly = !!arg('verify-only', false);
  const rebuild = !!arg('rebuild', false);
  const parity = Number(arg('parity', 0)) || 0;
  const resolved = path.resolve(dbPath);

  if (rebuild) assertNoService(resolved);

  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=10000;');
  if (rebuild) assertNoWriter(db);

  if (verifyOnly) {
    const v = fts.verify(db);
    let integrity = 'ok';
    try {
      fts.integrityCheck(db);
    } catch (err) {
      integrity = err.message;
    }
    console.log(JSON.stringify({ db: resolved, ...v, integrity }));
    db.close();
    process.exit(v.ok && integrity === 'ok' ? 0 : 1);
  }

  if (rebuild) {
    const before = fts.verify(db);
    const beforeBytes = fs.statSync(resolved).size;
    console.log(JSON.stringify({ db: resolved, phase: 'before', ...before, dbBytes: beforeBytes }));
    const orphans = before.orphans || 0;
    const lag = before.lag || 0;
    if (orphans > 0) {
      console.log(`检测到 ${orphans} 行孤儿索引（数据被删过但索引没删），开始重建`);
    } else if (lag > 0) {
      console.log(`索引落后 ${lag} 行，开始重建`);
    } else {
      console.log('索引与库不一致，开始重建');
    }
    // 重建期间告诉看门狗「别拉服务」：flag 放在库旁边，临时库/源码库都适用。
    const flag = path.join(path.dirname(resolved), 'stopped.flag');
    fs.writeFileSync(flag, `fts-rebuild pid=${process.pid} at=${new Date().toISOString()}\n`);
    rebuildFlag = flag;
    db.exec('DROP TABLE IF EXISTS fts_bg');
    fts.ensure(db);
    fts.metaSet(db, fts.LAST_ID_KEY, 0);
  }

  fts.ensure(db);
  const repaired = fts.repairConfig(db);
  const started = Date.now();
  let total = 0;
  let lastPrint = 0;

  for (;;) {
    const r = fts.buildStep(db, { batch });
    total += r.rows;
    if (total - lastPrint >= 200000) {
      lastPrint = total;
      const elapsed = (Date.now() - started) / 1000;
      console.log(
        `[fts] ${total} 行 ${elapsed.toFixed(1)}s ${(total / elapsed).toFixed(0)} 行/s lastId=${r.lastId}`
      );
    }
    if (r.done) break;
    if (maxRows && total >= maxRows) break;
    await new Promise((resolve) => setImmediate(resolve));
  }

  const ms = Date.now() - started;
  const v = fts.verify(db);
  const parityRes = parity ? parityCheck(db, parity) : null;
  let integrity = 'ok';
  try {
    fts.integrityCheck(db);
  } catch (err) {
    integrity = err.message;
  }
  const stat = fs.statSync(resolved);
  const out = {
    db: resolved,
    rebuild,
    batch,
    rowsThisRun: total,
    buildMs: ms,
    rowsPerSec: ms > 0 ? Math.round(total / (ms / 1000)) : 0,
    ...v,
    integrity,
    dbBytes: stat.size,
    lastId: fts.metaGet(db, fts.LAST_ID_KEY),
    repaired,
  };
  if (parityRes) out.parity = parityRes;
  console.log(JSON.stringify(out));
  if (rebuildFlag) {
    try {
      fs.unlinkSync(rebuildFlag);
    } catch {
      /* 标志已被删 */
    }
  }
  db.close();
  process.exit(v.ok && integrity === 'ok' && (!parityRes || parityRes.ok) ? 0 : 1);
}

main().catch((err) => {
  if (rebuildFlag) {
    try {
      fs.unlinkSync(rebuildFlag);
    } catch {
      /* 标志已被删 */
    }
  }
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
