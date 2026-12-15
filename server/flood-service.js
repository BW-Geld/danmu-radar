'use strict';

/** flood 只读计算：独立 worker，主线程只负责最后 36 行写。 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');

function compute({ dbPath, opts = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const w = new Worker(path.join(__dirname, 'flood-worker.js'), { workerData: { dbPath, opts } });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { w.terminate(); } catch { /* ignore */ }
      reject(new Error(`flood 计算超时 ${timeoutMs}ms`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    w.once('message', (msg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { w.terminate(); } catch { /* ignore */ }
      const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
      if (totalMs > 1000) {
        console.log(`[潮] worker total=${totalMs.toFixed(0)}ms open=${(msg.openMs || 0).toFixed(0)}ms compute=${(msg.computeMs || 0).toFixed(0)}ms`);
      }
      if (msg && msg.ok) resolve(msg.result);
      else reject(new Error((msg && msg.error) || 'flood worker 失败'));
    });
    w.once('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    w.once('exit', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`flood worker 提前退出 code=${code}`));
    });
  });
}

module.exports = { compute };
