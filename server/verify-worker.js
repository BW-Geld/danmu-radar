'use strict';

/**
 * 一次性 verify：只读连接跑 fts.verify()，跑完就退出。
 * 主线程不等它；冷页扫 239 万行要 10 秒，不能放在主线程。
 */

const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const fts = require('./fts');

try {
  const t0 = Date.now();
  const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000;');
  const v = fts.verify(db);
  db.close();
  parentPort.postMessage({ ok: true, ...v, ms: Date.now() - t0 });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
}
