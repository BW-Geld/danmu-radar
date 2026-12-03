'use strict';

// 用户索引 generation：失效后旧 promise 不能覆盖新索引，消费点要等新索引。
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/db');

const dbPath = path.join(os.tmpdir(), `danmu-user-index-${process.pid}.db`);
const store = new Store(dbPath);

(async () => {
  const ins = store.db.prepare(
    'INSERT INTO messages (rid, uid, nn, txt, ntxt, kind, cst) VALUES (?,?,?,?,?,?,?)'
  );
  ins.run(1, 'u1', '甲', '一', '一', 'chat', Date.now() - 1000);
  ins.run(1, 'u2', '乙', '二', '二', 'chat', Date.now() - 500);

  await store.warmUserIndex({ force: true });
  assert.ok(store._userIndex && store._userIndex.length === 2);
  const gen0 = store._userIndexGen;

  store.invalidateUserIndex();
  assert.strictEqual(store._userIndexGen, gen0 + 1);
  assert.strictEqual(store._userIndex, null);
  const first = store._userIndexPromise;
  assert.ok(first);

  // 旧一代还没完成就再次失效：旧 finally 不能把新 promise 擦掉
  store.invalidateUserIndex();
  const second = store._userIndexPromise;
  assert.ok(second && second !== first);
  await Promise.allSettled([first, second]);
  assert.strictEqual(store._userIndexGen, gen0 + 2);
  assert.ok(store._userIndex && store._userIndex.length === 2, '新索引应能重建');

  const rows = await store.topSendersAsync({ allTime: true, limit: 10 });
  assert.ok(Array.isArray(rows) && rows.length >= 2, '异步消费入口应拿到索引结果');

  console.log('test-user-index-invalidate OK');
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      store.close();
    } catch {
      /* ignore */
    }
    for (const f of [dbPath, dbPath + '-wal', dbPath + '-shm']) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
  });