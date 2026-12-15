'use strict';

/**
 * P2-6：各 worker 异常退出必须结算 busy，不能永远卡住。
 * 用假 Worker 在模块加载前替换 node:worker_threads.Worker，只触发 exit 不发 message/error。
 */

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const wt = require('node:worker_threads');

class FakeWorker extends EventEmitter {
  constructor(file, opts) {
    super();
    this.file = file;
    this.opts = opts;
    this.terminated = false;
    this.posted = [];
    FakeWorker.instances.push(this);
  }
  terminate() {
    this.terminated = true;
    return Promise.resolve(1);
  }
  postMessage(m) {
    this.posted.push(m);
  }
}
FakeWorker.instances = [];
const lastWorker = () => FakeWorker.instances[FakeWorker.instances.length - 1];
wt.Worker = FakeWorker;

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/db');
const ckpt = require('../server/ckpt-service');
const flood = require('../server/flood-service');
const ftsService = require('../server/fts-service');
const stats = require('../server/stats-service');

let passed = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) throw new Error(`${name} ${extra}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

(async () => {
  // ---- ckpt ----
  FakeWorker.instances = [];
  let p = ckpt.run({ dbPath: 'x' });
  lastWorker().emit('exit', 7);
  const cr = await p;
  ok('ckpt exit 结算为失败且 busy 复位', cr.ok === false && /提前退出/.test(cr.error) && ckpt.isBusy() === false, JSON.stringify(cr));
  p = ckpt.run({ dbPath: 'x' });
  lastWorker().emit('message', { ok: true, result: { busy: 0, log: 1, checkpointed: 1 } });
  const cr2 = await p;
  ok('ckpt exit 后下一轮可正常执行', cr2.ok === true);

  // ---- flood ----
  FakeWorker.instances = [];
  await assert.rejects(() => {
    const q = flood.compute({ dbPath: 'x' });
    lastWorker().emit('exit', 3);
    return q;
  }, /提前退出/);
  ok('flood exit 结算为拒绝', true);
  p = flood.compute({ dbPath: 'x' });
  lastWorker().emit('message', { ok: true, result: { events: 0 } });
  ok('flood exit 后下一轮可正常执行', (await p).events === 0);

  // ---- verify ----
  FakeWorker.instances = [];
  p = ftsService.verifyInWorker('x');
  lastWorker().emit('exit', 5);
  const vr = await p;
  ok('verify exit 结算为 ok:false', vr.ok === false && /提前退出/.test(vr.error), JSON.stringify(vr));
  p = ftsService.verifyInWorker('x');
  lastWorker().emit('message', { ok: true, indexed: 1, messages: 1 });
  const vr2 = await p;
  ok('verify exit 后 next 正常返回', vr2.ok === true);

  // ---- stats / rooms ----
  FakeWorker.instances = [];
  stats.store = { path: 'x', metaGet: () => null, metaSet: () => {} };
  stats.snapshot = { dbBytes: 0 };
  stats.log = () => {};
  stats.busy = false;
  stats.roomsBusy = false;
  stats.run();
  lastWorker().emit('exit', 9);
  ok('stats worker exit 释放 busy', stats.busy === false && stats.worker === null, JSON.stringify({ busy: stats.busy }));
  stats.run();
  lastWorker().emit('message', { ok: false, error: 'x' });
  ok('stats exit 后下一轮可正常启动', stats.worker === null && stats.busy === false);
  if (stats.timer) clearTimeout(stats.timer);

  stats.roomsBusy = false;
  stats.store = { path: 'x', metaGet: () => null, metaSet: () => {} };
  stats.runRooms();
  lastWorker().emit('exit', 4);
  ok('rooms worker exit 释放 roomsBusy', stats.roomsBusy === false && stats.roomsWorker === null);
  stats.runRooms();
  lastWorker().emit('message', { ok: true, rooms: [], ms: 1 });
  ok('rooms exit 后下一轮可正常启动', stats.roomsBusy === false && stats.roomsWorker === null);
  if (stats.roomsTimer) clearTimeout(stats.roomsTimer);
  stats.store = null;

  // ---- db user-index worker：code 0 但不发消息也要结算 ----
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-worker-exit-'));
  const store = new Store(path.join(dir, 'u.db'));
  try {
    store.insertBatch([{ rid: 1, uid: '1', nn: 'a', txt: 'hello', cst: 1800000000000, kind: 'chat' }]);
    FakeWorker.instances = [];
    const q = store._buildUserIndexAsync();
    lastWorker().emit('exit', 0);
    await assert.rejects(q, /worker 退出码 0/);
    ok('user-index worker 无消息退出 code=0 也结算', true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`test-audit-worker-exit: ${passed} 项通过`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
