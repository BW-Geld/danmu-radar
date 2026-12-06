'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');

try {
  const t0 = process.hrtime.bigint();
  const store = new Store(workerData.dbPath, { readOnly: true });
  const openMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const t1 = process.hrtime.bigint();
  const result = store._computeFloodEvents(workerData.opts || {});
  const computeMs = Number(process.hrtime.bigint() - t1) / 1e6;
  parentPort.postMessage({ ok: true, result, openMs, computeMs });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
}
