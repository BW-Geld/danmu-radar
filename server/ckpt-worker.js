'use strict';

/**
 * WAL checkpoint 只能整段执行：这个 SQLite 构建不支持
 * `wal_checkpoint(PASSIVE, page_count)`（实测 near "," syntax error）。
 * 所以把整段 checkpoint 放进独立 worker + 独立写连接，主线程不再被它卡住。
 */

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

try {
  const t0 = process.hrtime.bigint();
  const db = new DatabaseSync(workerData.dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  const r = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
  db.close();
  parentPort.postMessage({
    ok: true,
    result: r,
    ms: Number(process.hrtime.bigint() - t0) / 1e6,
  });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
}
