'use strict';

/**
 * 统计快照的 chat 口径与兼容性：
 * - stats-worker 的 merged/split 都要带 chatTotal/chatFirst/chatLast；
 * - coverage({known}) 读取 chat 字段，与 worker 的 chat 口径一致；
 * - 旧 v:1 快照缺 chat 字段时丢弃，不能当成 pending 0 用。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { Store } = require('../server/db');
const statsService = require('../server/stats-service');

const tmp = path.join(os.tmpdir(), `danmu-stats-snapshot-${process.pid}-${Date.now()}.db`);
const store = new Store(tmp);
const base = Date.now() - 100000;
store.insertBatch([
  { rid: 1, uid: '1', txt: 'a', cst: base, kind: 'chat', nn: 'a', source: 'live' },
  { rid: 1, uid: '2', txt: 'b', cst: base + 5000, kind: 'chat', nn: 'b', source: 'live' },
  { rid: 1, uid: '3', txt: 'gift', cst: base + 3000, kind: 'gift', nn: 'c', source: 'live' },
]);

function runStatsWorker(mode) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', 'server', 'stats-worker.js'), {
      workerData: { dbPath: tmp, mode },
    });
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
      fn(value);
    };
    w.once('message', (msg) => finish(resolve, msg));
    w.once('error', (err) => finish(reject, err));
  });
}

(async () => {
  try {
    for (const mode of ['merged', 'split']) {
      const msg = await runStatsWorker(mode);
      assert.ok(msg && msg.ok, `${mode} worker failed`);
      const s = msg.stats;
      assert.equal(s.total, 3, `${mode} total`);
      assert.equal(s.chatTotal, 2, `${mode} chatTotal`);
      assert.equal(s.chatFirst, base, `${mode} chatFirst`);
      assert.equal(s.chatLast, base + 5000, `${mode} chatLast`);
      const known = store.coverage({ known: s });
      assert.equal(known.messages, 2, `${mode} coverage known chatTotal`);
      assert.equal(known.first, base, `${mode} coverage known chatFirst`);
      assert.equal(known.last, base + 5000, `${mode} coverage known chatLast`);
      assert.equal(known.messages, store.coverage({ rid: 1 }).messages, `${mode} no-filter vs rid messages`);
    }

    // 旧 v:1 缺 chat 字段：用总计兜底加载，不能丢掉快照让页头显示 0。
    store.metaSet(
      'stats_snapshot',
      JSON.stringify({ v: 1, total: 3, users: 3, first: base, last: base + 5000, today: 3, dbBytes: 0 })
    );
    statsService.init({ store, log: () => {} });
    const legacy = statsService.get();
    assert.equal(legacy.total, 3, '旧快照 total');
    assert.equal(legacy.chatTotal, 3, '旧快照缺 chatTotal 时用 total 兜底');
    assert.equal(legacy.chatFirst, base, '旧快照缺 chatFirst 时用 first 兜底');
    assert.equal(legacy.chatLast, base + 5000, '旧快照缺 chatLast 时用 last 兜底');
    assert.ok(!legacy.pending, '旧快照加载后不应 pending');
    statsService.stop();

    // coverage 也兼容旧 known 形状（只有 first/last/total）。
    const legacyCov = store.coverage({ known: { total: 3, first: base, last: base + 5000 } });
    assert.equal(legacyCov.messages, 3, 'coverage 旧 known 兜底 messages');
    assert.equal(legacyCov.first, base, 'coverage 旧 known 兜底 first');
    assert.equal(legacyCov.last, base + 5000, 'coverage 旧 known 兜底 last');

    // 新 v:1 带 chat 字段：正常读取。
    store.metaSet(
      'stats_snapshot',
      JSON.stringify({
        v: 1,
        total: 3,
        users: 3,
        first: base,
        last: base + 5000,
        chatTotal: 2,
        chatFirst: base,
        chatLast: base + 5000,
        today: 3,
        dbBytes: 0,
      })
    );
    statsService.init({ store, log: () => {} });
    assert.equal(statsService.get().chatTotal, 2, '新快照 chatTotal');
    assert.equal(statsService.get().chatLast, base + 5000, '新快照 chatLast');
    statsService.stop();

    console.log('✓ 统计快照 chat 字段 / coverage known / 旧快照兼容 全部通过');
  } finally {
    store.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.rmSync(tmp + suffix, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
