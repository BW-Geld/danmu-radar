'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { parentPort, workerData } = require('node:worker_threads');

const counter = new Int32Array(workerData.hb);
const pathView = new Uint8Array(workerData.pathBuf);
const i32 = new Int32Array(workerData.phaseBuf);
const f64 = new Float64Array(workerData.phaseBuf);
const statusI32 = workerData.statusBuf ? new Int32Array(workerData.statusBuf) : null;
const statusF64 = workerData.statusBuf ? new Float64Array(workerData.statusBuf) : null;
const statusBytes = workerData.statusBuf ? new Uint8Array(workerData.statusBuf) : null;
const appStart = workerData.appStart || Date.now();
const file = workerData.file;
const pid = workerData.pid;
const dbPath = workerData.dbPath;
const nodeExe = workerData.nodeExe;
const NAMES = require('./phases').NAMES;

const PHASE_SLOTS = 512;
const PHASE_SLOT = 16;
const PHASE_HEAD = 16;

let lastBeat = Atomics.load(counter, 0);
let lastChange = Date.now();
let frozenSince = 0;
let dumped = false;
let probed = false;
let stillAt = 0;

function readInflight() {
  try {
    if (!statusI32 || !statusF64 || !statusBytes) return 'inflight=?';
    const len = statusI32[4] | 0;
    const statsAt = statusF64[1];
    const sinceStats = statsAt ? `${Date.now() - statsAt}ms` : '?';
    const uptime = `${Math.round((Date.now() - appStart) / 1000)}s`;
    if (!len) return `inflight=empty uptime=${uptime} since_stats=${sinceStats}`;
    const url = Buffer.from(statusBytes.subarray(24, 24 + len)).toString('utf8');
    return `inflight=${url} age=${Date.now() - statusF64[0]}ms uptime=${uptime} since_stats=${sinceStats}`;
  } catch {
    return 'inflight=?';
  }
}

function readPath() {
  try {
    const len = pathView[0] | (pathView[1] << 8);
    if (!len) return '';
    return Buffer.from(pathView.buffer, 2, len).toString('utf8');
  } catch {
    return '';
  }
}

function dumpPhases(n = 8) {
  try {
    const w = Atomics.load(i32, 1) >>> 0;
    const out = [];
    for (let k = Math.max(0, 8 - Math.min(n, w)); k < 8; k++) {
      const idx = (w - 8 + k) >>> 0;
      const off = PHASE_HEAD + (idx % PHASE_SLOTS) * PHASE_SLOT;
      const code = Atomics.load(i32, off >> 2) >>> 0;
      const arg = Atomics.load(i32, (off >> 2) + 1) | 0;
      const ts = f64[(off + 8) >> 3];
      if (!code) continue;
      const age = ts ? `${Math.max(0, Date.now() - ts)}ms-ago` : '?';
      out.push(`${NAMES[code] || code}${arg ? `(${arg})` : ''}@${age}`);
    }
    return out.join(' -> ');
  } catch {
    return '';
  }
}

function write(line) {
  try {
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`);
  } catch {
    /* ignore */
  }
}

/** 冻结时用独立进程只读探一下同一个库，切分「文件/锁」与「进程内部」。 */
function probe() {
  if (!dbPath || !nodeExe) return;
  const code = `
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(process.argv[1], { readOnly: true });
    const t = Date.now();
    d.prepare('SELECT txt FROM messages LIMIT 1').get();
    console.log('probe', Date.now() - t);
    d.close();
  `;
  const t0 = Date.now();
  let done = false;
  let child;
  try {
    child = spawn(nodeExe, ['-e', code, dbPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    write(`probe spawn-error ${err.message}`);
    return;
  }
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', () => {});
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    write(`probe timeout pid=${pid} waited=${Date.now() - t0}ms db=${dbPath}`);
  }, 3000);
  child.on('exit', (codeNum) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    const ms = Date.now() - t0;
    write(`probe ok ${ms}ms exit=${codeNum} out=${out.trim().slice(0, 60)}`);
  });
  child.on('error', (err) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    write(`probe error ${err.message}`);
  });
}

const timer = setInterval(() => {
  const now = Date.now();
  const beat = Atomics.load(counter, 0);
  if (beat !== lastBeat) {
    lastBeat = beat;
    if (frozenSince) {
      write(`freeze-end pid=${pid} total=${now - frozenSince}ms`);
      frozenSince = 0;
    }
    lastChange = now;
    dumped = false;
    probed = false;
    stillAt = 0;
    return;
  }

  const gap = now - lastChange;
  if (!frozenSince && gap >= 2000) {
    frozenSince = now - gap;
    stillAt = now;
    dumped = true;
    write(
      `freeze-begin pid=${pid} gap=${gap}ms last=${readPath()} ${readInflight()} phases=${dumpPhases(8)}`
    );
  }
  if (gap >= 5000 && !probed) {
    probed = true;
    probe();
  }
  if (frozenSince && now - stillAt >= 15000) {
    stillAt = now;
    write(`freeze-still pid=${pid} total=${now - frozenSince}ms phases=${dumpPhases(8)}`);
  }
}, 200);

timer.unref();
parentPort.on('message', (msg) => {
  if (msg === 'stop') {
    clearInterval(timer);
    process.exit(0);
  }
});
