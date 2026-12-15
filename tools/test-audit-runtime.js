'use strict';

/**
 * 0.7.2 审计 B 批次运行时回归：
 * P0-5 补发窗口只认重连时刻附近的旧消息；P1-6 并发 add / 旧 client 监听失效；
 * P1-5 启动锁不按年龄判过期，存活 pid 的锁不能被抢。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { Store } = require('../server/db');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-runtime-'));
let passed = 0;
const ok = (name) => {
  passed++;
  console.log('  ✓ ' + name);
};

// 在 require collector 之前把 douyu 换成假实现
const douyu = require('../server/douyu');
let created = [];
class FakeClient extends EventEmitter {
  constructor(info) {
    super();
    this.info = info;
    this.stopped = false;
    this.started = false;
    this.stats = { received: 0, chats: 0, reconnects: 0, since: Date.now() };
    created.push(this);
  }
  start() {
    this.started = true;
    return Promise.resolve();
  }
  stop() {
    this.stopped = true;
    this.emit('status', { state: 'stopped' });
  }
}
douyu.DanmuClient = FakeClient;
douyu.fetchRoomInfo = async (input) => {
  const rid = Number(String(input).replace(/\D/g, '')) || 1;
  return { rid, name: '测试房' + rid, owner: '主播', avatar: '' };
};
const { Collector } = require('../server/collector');

(async () => {
  const store = new Store(path.join(dir, 'runtime.db'));
  const collector = new Collector(store, { onLog: () => {} });

  // ---- P0-5 重连窗口 + rid 隔离 ----
  {
    const c = new Collector(store, { onLog: () => {} });
    const m = { rid: 1, uid: 'u1', txt: '同一句', cst: 10000 };
    assert.strictEqual(c._isReplay(m), false, '首次出现应放行');
    c.replaySince.set(1, 10000);
    c.replayUntil.set(1, Date.now() + 90000);
    assert.strictEqual(
      c._isReplay({ ...m, cst: 10000 + 5000 }),
      false,
      '重连之后 2 秒外的新消息不能按补发误杀'
    );
    assert.strictEqual(
      c._isReplay({ ...m, cst: 10000 + 500 }),
      true,
      '重连时刻附近的旧消息仍按补发去重'
    );
    assert.strictEqual(
      c._isReplay({ ...m, rid: 2, cst: 10000 + 500 }),
      false,
      '不同房间的同样内容不能互相吞掉'
    );
    const now = Date.now();
    c._noteText({ rid: 1, uid: 'a', txt: '复读' }, now);
    c._noteText({ rid: 1, uid: 'b', txt: '复读' }, now);
    c._noteText({ rid: 1, uid: 'c', txt: '复读' }, now);
    assert.strictEqual(c._isFlood({ rid: 1, uid: 'd', txt: '复读' }, now), true);
    assert.strictEqual(c._isFlood({ rid: 2, uid: 'd', txt: '复读' }, now), false, '潮判定按房间隔离');
    ok('P0-5 重连窗口只认重连时刻附近旧消息，去重 key 按 rid 隔离');
  }

  // ---- P1-6 并发 add / 不覆盖未启动 client / 旧监听失效 ----
  {
    created = [];
    const rs = await Promise.all([collector.add('101'), collector.add('101')]);
    assert.strictEqual(rs.length, 2);
    assert.strictEqual(collector.clients.size, 1);
    assert.strictEqual(created.length, 1, '并发 add 只能建一个 client');
    const entry = collector.get(101);
    const old = entry.client;
    assert.strictEqual(old.started, true);
    entry.state = 'offline';
    old.stats.reconnects = 0;
    const again = await collector.add('101');
    assert.strictEqual(again.existed, true);
    assert.strictEqual(created.length, 1, '已有未 online 的 client 时 add 不能覆盖重建');
    assert.strictEqual(entry.client, old);
    // 旧 client 真的停了，再 add 才允许重建
    old.stopped = true;
    await collector.add('101');
    assert.strictEqual(created.length, 2, '旧 client stopped 后应重建');
    const fresh = entry.client;
    assert.notStrictEqual(fresh, old);
    const before = collector.buffer.length;
    old.emit('chat', { rid: 101, uid: 'old', txt: '旧连接的消息', cst: Date.now() });
    old.emit('status', { state: 'online', port: 1 });
    assert.strictEqual(collector.buffer.length, before, '旧 client 的 chat 不能再进缓冲');
    assert.strictEqual(entry.state, 'connecting', '旧 client 的 status 不能改新状态');
    collector.stop(101);
    assert.strictEqual(collector.clients.has(101), false);
    const afterStop = collector.buffer.length;
    fresh.emit('chat', { rid: 101, uid: 'x', txt: '停止后的消息', cst: Date.now() });
    assert.strictEqual(collector.buffer.length, afterStop, 'stop 后旧 client 消息不能再进缓冲');
    ok('P1-6 并发 add 串行、未 online 的旧 client 不被覆盖、旧监听失效');
  }

  collector.stopAll();
  store.close();

  // ---- P1-5 启动锁 ----
  {
    const lockDir = path.join(dir, 'lock-alive');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'startup.lock');
    const dbPath = path.join(lockDir, 'x.db');
    const guard = path.join(root, 'server', 'startup-guard.js');
    // 活着的 pid（本测试进程）即使锁很旧也不能被抢
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, at: Date.now() - 20 * 60 * 1000, nonce: 'old' })
    );
    const r1 = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(guard)}).acquireStartupLock()`], {
      env: { ...process.env, DANMU_DB: dbPath },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.strictEqual(r1.status, 0, r1.stderr);
    assert.ok(!/ACQUIRED/.test(r1.stdout));
    const old = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    assert.strictEqual(old.pid, process.pid, '活 pid 的旧锁必须保留');
    ok('P1-5 超过 10 分钟的活实例锁仍不可抢');

    // 死 pid 的锁可清
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = dead.pid;
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: deadPid, at: Date.now(), nonce: 'dead' })
    );
    const r2 = spawnSync(
      process.execPath,
      ['-e', `const g=require(${JSON.stringify(guard)}); const l=g.acquireStartupLock(); console.log('ACQUIRED'); l.release();`],
      { env: { ...process.env, DANMU_DB: dbPath }, encoding: 'utf8', timeout: 10000 }
    );
    assert.strictEqual(r2.status, 0, r2.stderr);
    assert.ok(/ACQUIRED/.test(r2.stdout), '死 pid 的锁应被清掉并获取成功');
    ok('P1-5 死 pid 留下的锁允许接管');

    // release 只删自己 nonce 的锁
    process.env.DANMU_DB = dbPath;
    delete require.cache[require.resolve('../server/startup-guard')];
    const sg = require('../server/startup-guard');
    fs.rmSync(lockFile, { force: true });
    const own = sg.acquireStartupLock();
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, nonce: 'other' }));
    own.release();
    assert.strictEqual(fs.existsSync(lockFile), true, '别的实例换过的锁不能被误删');
    fs.rmSync(lockFile, { force: true });
    ok('P1-5 release 只删除自己 nonce 的锁');
  }

  console.log(`test-audit-runtime: ${passed} 项通过`);
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
