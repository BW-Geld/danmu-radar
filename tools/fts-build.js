'use strict';

/**
 * 0.7.0 S1：在指定库上构建 bigram FTS（可断点续）。
 *
 * 用法：
 *   node tools\fts-build.js --db <库路径> [--batch 5000] [--max-rows N] [--verify-only]
 *
 * 例：
 *   node tools\fts-build.js --db .tmp\s1-fts.db --max-rows 1000000
 *   node tools\fts-build.js --db .tmp\s1-fts.db
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const fts = require('../server/fts');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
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
  const resolved = path.resolve(dbPath);

  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=10000;');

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
  let integrity = 'ok';
  try {
    fts.integrityCheck(db);
  } catch (err) {
    integrity = err.message;
  }
  const stat = fs.statSync(resolved);
  const out = {
    db: resolved,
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
  console.log(JSON.stringify(out));
  db.close();
  process.exit(v.ok && integrity === 'ok' ? 0 : 1);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
