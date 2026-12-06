'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');

let store = null;

async function main() {
  store = new Store(workerData.dbPath);
  let batch = Math.max(100, Number(workerData.batch) || 2000);
  let total = 0;
  for (;;) {
    const used = batch;
    const t0 = process.hrtime.bigint();
    const n = store.backfillTopics(used);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    total += n;
    parentPort.postMessage({ type: 'progress', total, n, ms, batch: used });
    if (ms > 200) {
      const next = Math.max(200, Math.floor(used / 4));
      console.log(`[回填] 一批 ${n} 行用时 ${ms.toFixed(0)}ms（含等写锁），下一批降到 ${next} 行`);
      batch = next;
    } else if (ms < 50 && batch < 2000) {
      batch = Math.min(2000, batch * 2);
    }
    if (n < used) break;
    await new Promise((r) => setTimeout(r, 0)); // 让出，别连续霸占写锁
  }
  store.metaSet('topic_v1', String(Date.now()));
  parentPort.postMessage({ type: 'done', total });
}

main()
  .catch((err) => {
    parentPort.postMessage({ type: 'error', error: err && err.message ? err.message : String(err) });
  })
  .finally(() => {
    try {
      if (store) store.close();
    } catch {
      /* ignore */
    }
  });
