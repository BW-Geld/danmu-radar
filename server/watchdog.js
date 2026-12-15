'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

/**
 * 主线程心跳 + 阶段环形缓冲 + 独立 worker 看守。
 *
 * 主线程卡住时 setInterval 本身也会停，所以日志必须由 worker 自己写。
 * phase() 只做 Atomics 写，不碰 I/O；worker 在断电式卡死时也能读到最后一个阶段。
 */
const PHASE_SLOTS = 512;
const PHASE_SLOT = 16; // [0]u32 code, [4]u32 arg, [8]f64 ts
const PHASE_HEAD = 16;
const PHASE_BYTES = PHASE_HEAD + PHASE_SLOTS * PHASE_SLOT;

let sink = null;

/** 主线程调用：标一个阶段（code 见 phases.js），arg 可选（批次号/行数等）。 */
function phase(code, arg = 0) {
  const s = sink;
  if (!s) return;
  try {
    const idx = Atomics.add(s.i32, 1, 1) >>> 0; // 写指针
    const off = PHASE_HEAD + (idx % PHASE_SLOTS) * PHASE_SLOT;
    Atomics.store(s.i32, (off >> 2) + 1, arg | 0);
    Atomics.store(s.i32, off >> 2, code | 0);
    s.f64[(off + 8) >> 3] = Date.now();
    Atomics.add(s.i32, 0, 1); // seq 最后加：worker 读到的 seq 一定对应完整槽
  } catch {
    /* 观测失败不能影响业务 */
  }
}

function startWatchdog(file, { dbPath } = {}) {
  try {
    const hb = new SharedArrayBuffer(8);
    const counter = new Int32Array(hb);
    const pathBuf = new SharedArrayBuffer(512);
    const phaseBuf = new SharedArrayBuffer(PHASE_BYTES);
    const i32 = new Int32Array(phaseBuf);
    const f64 = new Float64Array(phaseBuf);
    // 观测：卡住时正在处理的请求 + 距上次 /api/stats 完成多久。worker 只读。
    const statusBuf = new SharedArrayBuffer(512);
    const statusI32 = new Int32Array(statusBuf);
    const statusF64 = new Float64Array(statusBuf);
    const statusBytes = new Uint8Array(statusBuf);
    const statusEncoder = new TextEncoder();
    sink = { i32, f64 };

    const worker = new Worker(path.join(__dirname, 'watchdog-worker.js'), {
      workerData: {
        hb,
        pathBuf,
        phaseBuf,
        statusBuf,
        appStart: Date.now() - Math.round(process.uptime() * 1000),
        file,
        pid: process.pid,
        dbPath: dbPath || '',
        nodeExe: process.execPath,
      },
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
      setInflight(url, startedAt) {
        try {
          const bytes = statusEncoder.encode(String(url || '').slice(0, 240));
          statusBytes.set(bytes, 24);
          statusI32[4] = bytes.length;
          statusF64[0] = startedAt || Date.now();
        } catch {
          /* ignore */
        }
      },
      clearInflight() {
        try {
          statusI32[4] = 0;
          statusF64[0] = 0;
        } catch {
          /* ignore */
        }
      },
      setStatsDone() {
        try {
          statusF64[1] = Date.now();
        } catch {
          /* ignore */
        }
      },
      phase,
      stop() {
        clearInterval(beater);
        sink = null;
        try {
          worker.postMessage('stop');
          worker.terminate();
        } catch {
          /* ignore */
        }
      },
    };
  } catch {
    return { note() {}, phase() {}, stop() {} };
  }
}

module.exports = { startWatchdog, phase };
