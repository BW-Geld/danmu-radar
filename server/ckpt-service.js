'use strict';

/** 周期性 WAL 回收：放在独立 worker，主线程只拿结果，不参与拷贝。 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');

let busy = false;

function isBusy() {
  return busy;
}

function run({ dbPath, timeoutMs = 120000 } = {}) {
  if (busy) return Promise.resolve({ skipped: 'busy' });
  busy = true;
  const beganAt = Date.now();
  const beginIso = new Date(beganAt).toISOString();
  console.log(`[ckpt] begin at=${beginIso}`);
  return new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    const finish = (out) => {
      if (done) return;
      done = true;
      busy = false;
      const r = (out && out.result) || {};
      console.log(
        `[ckpt] end at=${new Date().toISOString()} begin=${beginIso} 耗时=${Date.now() - beganAt}ms busy=${r.busy == null ? '?' : r.busy} log=${r.log == null ? '?' : r.log} checkpointed=${r.checkpointed == null ? '?' : r.checkpointed}`
      );
      resolve(out);
    };
    let w;
    try {
      w = new Worker(path.join(__dirname, 'ckpt-worker.js'), { workerData: { dbPath } });
    } catch (err) {
      finish({ ok: false, error: err.message });
      return;
    }
    const timer = setTimeout(() => {
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
      finish({ ok: false, error: `checkpoint 超时 ${timeoutMs}ms`, ms: Date.now() - t0 });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    w.once('message', (msg) => {
      clearTimeout(timer);
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
      finish({ ...msg, ms: msg.ms || Date.now() - t0 });
    });
    w.once('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: err.message, ms: Date.now() - t0 });
    });
    w.once('exit', (code) => {
      if (done) return;
      clearTimeout(timer);
      finish({ ok: false, error: `ckpt worker 提前退出 code=${code}`, ms: Date.now() - t0 });
    });
  });
}

module.exports = { run, isBusy };
