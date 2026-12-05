'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { dataDir } = require('./startup-guard');

const T0 = process.hrtime.bigint();
const START_FILE = path.join(dataDir(), 'startup.log');
const REQ_FILE = path.join(dataDir(), 'request.log');
const REQ_MAX = 2 * 1024 * 1024;

let startFd = null;
let reqFd = null;

function ensureDir() {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
  } catch {
    /* ignore */
  }
}

function writeStart(text) {
  try {
    ensureDir();
    if (startFd === null) startFd = fs.openSync(START_FILE, 'a');
    fs.writeSync(startFd, `[${new Date().toISOString()}] ${text}\n`);
  } catch {
    /* 观测失败不能影响启动 */
  }
}

function rotateReq() {
  try {
    if (!fs.existsSync(REQ_FILE)) return;
    if (fs.statSync(REQ_FILE).size < REQ_MAX) return;
    const old = `${REQ_FILE}.old`;
    if (fs.existsSync(old)) fs.rmSync(old, { force: true });
    fs.renameSync(REQ_FILE, old);
    if (reqFd !== null) {
      try {
        fs.closeSync(reqFd);
      } catch {
        /* ignore */
      }
      reqFd = null;
    }
  } catch {
    /* ignore */
  }
}

function writeReq(text) {
  try {
    ensureDir();
    rotateReq();
    if (reqFd === null) reqFd = fs.openSync(REQ_FILE, 'a');
    fs.writeSync(reqFd, `[${new Date().toISOString()}] ${text}\n`);
  } catch {
    /* ignore */
  }
}

function mark(name, extra = '') {
  const ms = Number(process.hrtime.bigint() - T0) / 1e6;
  writeStart(`+${ms.toFixed(0)}ms ${name}${extra ? ` ${extra}` : ''}`);
}

/** worker 里拿不到主线程栈，至少留下“谁在跑、跑了多久”的开始行。 */
function timedSync(name, fn, extra = '') {
  const ms0 = Number(process.hrtime.bigint() - T0) / 1e6;
  writeStart(`+${ms0.toFixed(0)}ms start ${name}${extra ? ` ${extra}` : ''}`);
  const started = process.hrtime.bigint();
  try {
    return fn();
  } finally {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    if (ms >= 500) {
      writeStart(`+${(Number(process.hrtime.bigint() - T0) / 1e6).toFixed(0)}ms end ${name} ${ms.toFixed(0)}ms`);
    }
  }
}

function noteRequest(id, name) {
  // 只记重接口，避免 15 秒轮询把 request.log 写爆。
  if (!/^\/(board|users|search|prune|library|rooms|timeline|highlights)(\/|$)/.test(name)) return;
  writeReq(`req #${id} ${name}`);
}

function logParent() {
  const ppid = process.ppid;
  writeStart(`pid=${process.pid} ppid=${ppid} argv=${process.argv.slice(2).join(' ').slice(0, 500)}`);
  try {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${ppid}").CommandLine`,
      ],
      { timeout: 2000, windowsHide: true },
      (err, stdout) => {
        const text = String(stdout || '').trim();
        if (!err && text) writeStart(`parent ${ppid} ${text.slice(0, 800)}`);
      }
    );
  } catch {
    /* ignore */
  }
}

function close() {
  for (const fd of [startFd, reqFd]) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  startFd = null;
  reqFd = null;
}

module.exports = { mark, timedSync, noteRequest, logParent, close };