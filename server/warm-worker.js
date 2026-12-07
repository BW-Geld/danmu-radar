'use strict';

/** ntxt 预热：按 id 顺序读一整列，把页缓存填热；只在启动后跑一次，检索优先。 */

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');

let store = null;
try {
  store = new Store(workerData.dbPath, { readOnly: true });
  const rows = store.db
    .prepare('SELECT id, ntxt FROM messages WHERE id > ? ORDER BY id LIMIT ?')
    .all(workerData.fromId || 0, workerData.limit || 20000);
  const lastId = rows.length ? rows[rows.length - 1].id : workerData.fromId || 0;
  parentPort.postMessage({ ok: true, n: rows.length, lastId });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
} finally {
  try {
    if (store) store.close();
  } catch {
    /* ignore */
  }
}
