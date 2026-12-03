'use strict';

// 数据库备份的离线 VACUUM INTO：主线程不读 800MB 库，避免清理时卡住采集/SSE/HTTP。
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');

try {
  const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
  const dest = String(workerData.dest).replace(/'/g, "''");
  db.exec(`VACUUM INTO '${dest}'`);
  db.close();
  parentPort.postMessage({ ok: true, bytes: fs.statSync(workerData.dest).size });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
}