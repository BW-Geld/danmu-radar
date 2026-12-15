'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** 当前实例实际使用的数据目录；临时实例（DANMU_DB）会落到自己的目录。 */
function dataDir() {
  const db = process.env.DANMU_DB;
  if (db) return path.dirname(path.resolve(db));
  return path.join(__dirname, '..', 'data');
}

function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * 同一数据目录只允许一个实例进入启动流程。
 * 锁里带 pid/父进程/时间；进程被强杀留下的锁，只有 pid 确实不在了才允许清掉。
 */
function acquireStartupLock() {
  const dir = dataDir();
  const file = path.join(dir, 'startup.lock');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return { file, dir, release() {} };
  }

  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    ppid: process.ppid,
    at: Date.now(),
    argv: process.argv.slice(2),
    nonce,
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return {
        file,
        dir,
        release() {
          try {
            const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (cur && cur.pid === process.pid && cur.nonce === nonce) fs.rmSync(file, { force: true });
          } catch {
            /* ignore */
          }
        },
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return { file, dir, release() {} };
      }
      let old = null;
      try {
        old = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        /* 旧锁损坏，按过期处理 */
      }
      // 不按锁的年龄判过期：超过 10 分钟的活实例仍然是活实例，不能把它的锁删掉。
      // 只有 pid 确实不在了（或锁文件损坏）才清掉陈旧锁。
      if (old && old.pid && old.pid !== process.pid && pidAlive(old.pid)) {
        console.error(
          `[启动] 已有实例 pid=${old.pid}（启动于 ${new Date(Number(old.at) || 0).toISOString()}），本次退出`
        );
        process.exit(0);
      }
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  return { file, dir, release() {} };
}

module.exports = { acquireStartupLock, dataDir };
