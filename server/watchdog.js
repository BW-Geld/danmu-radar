'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

/**
 * 主线程心跳 + 独立 worker 看守。
 * 主线程卡住时 setInterval 本身也会停，所以日志必须由 worker 自己写。
 */
function startWatchdog(file) {
  try {
    const hb = new SharedArrayBuffer(8);
    const counter = new Int32Array(hb);
    const pathBuf = new SharedArrayBuffer(512);
    const worker = new Worker(path.join(__dirname, 'watchdog-worker.js'), {
      workerData: { hb, pathBuf, file, pid: process.pid },
    });
    worker.on('error', () => {
      /* 观测失败不能影响服务 */
    });
    worker.unref();

    const beater = setInterval(() => {
      Atomics.add(counter, 0, 1);
    }, 200);
    beater.unref();

    let encoder = null;
    return {
      note(url) {
        try {
          if (!encoder) encoder = new TextEncoder();
          const bytes = encoder.encode(String(url || '').slice(0, 240));
          const view = new Uint8Array(pathBuf);
          view[0] = bytes.length & 0xff;
          view[1] = (bytes.length >> 8) & 0xff;
          view.set(bytes, 2);
        } catch {
          /* ignore */
        }
      },
      stop() {
        clearInterval(beater);
        try {
          worker.postMessage('stop');
          worker.terminate();
        } catch {
          /* ignore */
        }
      },
    };
  } catch {
    return { note() {}, stop() {} };
  }
}

module.exports = { startWatchdog };