'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');

let store = null;
try {
  store = new Store(workerData.dbPath);
  const batch = Math.max(100, Number(workerData.batch) || 2000);
  let total = 0;
  for (;;) {
    const n = store.backfillTopics(batch);
    total += n;
    parentPort.postMessage({ type: 'progress', total, n });
    if (n < batch) break;
  }
  store.metaSet('topic_v1', String(Date.now()));
  parentPort.postMessage({ type: 'done', total });
} catch (err) {
  parentPort.postMessage({ type: 'error', error: err && err.message ? err.message : String(err) });
} finally {
  try {
    if (store) store.close();
  } catch {
    /* ignore */
  }
}