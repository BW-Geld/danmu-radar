'use strict';

/** 回填 worker：只读连接，只做 SELECT + 纯 JS 计算；写由主线程 applyTopicRows 完成。 */

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');
const { classify } = require('./topics');
const { stemOf, keyOf } = require('./text');

let store = null;

async function main() {
  store = new Store(workerData.dbPath, { readOnly: true });
  if (!workerData.force && !workerData.pending && store.metaGet('topic_v1')) {
    console.log('[回填] 已完成过（meta.topic_v1 存在），跳过');
    parentPort.postMessage({ type: 'done', total: 0 });
    return;
  }
  const batch = Math.max(100, Math.min(2000, Number(workerData.batch) || 500));
  let total = 0;
  let lastId = 0;
  for (;;) {
    const rows = workerData.force
      ? store.topicRowsAfterId(batch, lastId)
      : store.pendingTopicRows(batch, lastId);
    if (!rows.length) break;
    const out = rows.map((r) => ({
      id: r.id,
      topic: classify(r.txt || ''),
      stem: stemOf(r.txt || ''),
      ntxt: keyOf(r.txt || ''),
    }));
    lastId = rows[rows.length - 1].id;
    total += out.length;
    parentPort.postMessage({ type: 'batch', rows: out, total });
    await new Promise((resolve) => parentPort.once('message', resolve)); // 等主线程写完再取下一批
    if (rows.length < batch) break;
  }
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
