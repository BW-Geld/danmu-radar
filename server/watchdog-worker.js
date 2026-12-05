'use strict';

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');

const counter = new Int32Array(workerData.hb);
const pathView = new Uint8Array(workerData.pathBuf);
const file = workerData.file;
const pid = workerData.pid;

let last = Atomics.load(counter, 0);
let lastChange = Date.now();
let warned = false;

function readPath() {
  try {
    const len = pathView[0] | (pathView[1] << 8);
    if (!len) return '';
    return Buffer.from(pathView.buffer, 2, len).toString('utf8');
  } catch {
    return '';
  }
}

const timer = setInterval(() => {
  const now = Date.now();
  const v = Atomics.load(counter, 0);
  if (v !== last) {
    last = v;
    lastChange = now;
    warned = false;
    return;
  }
  const gap = now - lastChange;
  if (warned || gap < 10000) return;
  warned = true;
  try {
    fs.appendFileSync(
      file,
      `[${new Date().toISOString()}] freeze pid=${pid} gap=${gap}ms last=${readPath()}\n`
    );
  } catch {
    /* ignore */
  }
}, 1000);

timer.unref();
parentPort.on('message', (msg) => {
  if (msg === 'stop') {
    clearInterval(timer);
    process.exit(0);
  }
});