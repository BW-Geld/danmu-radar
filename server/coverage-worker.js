'use strict';

/** 带筛选的 coverage：messages 全表聚合放进只读 worker，主线程只等结果。 */

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');

const { dbPath, rid = 0, from = 0, to = 0 } = workerData || {};
let store = null;

try {
  store = new Store(dbPath, { readOnly: true });
  parentPort.postMessage({ ok: true, coverage: store.coverage({ rid, from, to }) });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
} finally {
  try {
    if (store) store.close();
  } catch {
    /* ignore */
  }
}
