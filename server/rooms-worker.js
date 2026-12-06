'use strict';

/** 房间汇总 worker：只读连接，算完回主线程；主线程只读缓存/持久化快照。 */

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');

let store = null;
try {
  store = new Store(workerData.dbPath, { readOnly: true });
  const t0 = process.hrtime.bigint();
  const rooms = store.messageRoomSummary({ fresh: true });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  parentPort.postMessage({ ok: true, rooms, ms });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
} finally {
  try {
    if (store) store.close();
  } catch {
    /* ignore */
  }
}
