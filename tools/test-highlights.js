'use strict';

/** 看点巡检纯逻辑 + 高亮落库的回归测试。 */

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert');
const hl = require('../server/highlights');
const { Store } = require('../server/db');
const { applyCst } = require('../server/douyu');

(async () => {
  // 0. 未来时间戳钳制：cst 用到达时间，rawCst 保留原值
  const now = 2_000_000_000_000;
  const future = applyCst(now + 20000, now);
  assert.equal(future.cst, now);
  assert.equal(future.rawCst, now + 20000);
  assert.equal(future.ahead, 20000);
  const normal = applyCst(now - 1000, now);
  assert.equal(normal.cst, now - 1000);
  assert.equal(normal.rawCst, now - 1000);

  // 1. 扁平 status：旧代码的 info.room.show_status 必须判成非在播
  assert.equal(hl.roomIsLive({ status: 'live' }), 1);
  assert.equal(hl.roomIsLive({ status: 'offline' }), 0);
  assert.equal(hl.roomIsLive({ room: { show_status: 1 } }), 0, '不能再认 room.show_status');

  // 2. 两次观察 + confirmMs，不重复 final，回到 live 清零
  const t0 = 1_000_000;
  let r = hl.observeRoom(null, 0, t0, 60000);
  assert.equal(r.final, false);
  assert.equal(r.state.offlineSince, t0);
  r = hl.observeRoom(r.state, 0, t0 + 59999, 60000);
  assert.equal(r.final, false);
  r = hl.observeRoom(r.state, 0, t0 + 60000, 60000);
  assert.equal(r.final, true);
  hl.markFinalized(r.state);
  assert.equal(hl.observeRoom(r.state, 0, t0 + 120000, 60000).final, false, 'final 不应重复触发');
  r = hl.observeRoom(r.state, 1, t0 + 180000, 60000);
  assert.equal(r.state.live, 1);
  assert.equal(r.state.finalized, false);
  assert.equal(hl.observeRoom(r.state, 0, t0 + 181000, 60000).final, false, '回到 live 后重新计 streak');

  // 3. 默认只巡检 collector；stored 要显式纳入；onlyRids 过滤
  const collectorRooms = [{ rid: 1 }, { rid: 2 }];
  const storedRooms = [{ rid: 2 }, { rid: 3 }];
  assert.deepEqual(
    hl.selectHighlightRooms({ collectorRooms, storedRooms }).map((x) => x.rid),
    [1, 2]
  );
  assert.deepEqual(
    hl.selectHighlightRooms({ collectorRooms, storedRooms, includeStored: true }).map((x) => x.rid),
    [1, 2, 3]
  );
  assert.deepEqual(
    hl.selectHighlightRooms({
      collectorRooms,
      storedRooms,
      includeStored: true,
      onlyRids: new Set([3]),
    }).map((x) => x.rid),
    [3]
  );

  // 4. 落库：added/changed、heat 不算 changed、final ids 只标指定行、cstRaw 影响指纹
  const tmp = path.join(os.tmpdir(), `danmu-highlights-${Date.now()}.db`);
  const store = new Store(tmp);
  store.open();
  try {
    const now = Date.now();
    const base = [
      { id: 'h1', start: now - 2000, end: 0, title: '标题一', summary: '摘要一', desc: '描述一', heat: 10 },
      { id: 'h2', start: now - 1000, end: 0, title: '标题二', summary: '摘要二', desc: '描述二', heat: 20 },
    ];

    let saved = store.saveHighlights(1, 'showA', base, { final: false });
    assert.deepEqual(saved, { added: 2, changed: 0 });

    saved = store.saveHighlights(1, 'showA', [{ ...base[0], heat: 999 }], { final: false });
    assert.deepEqual(saved, { added: 0, changed: 0 }, 'heat 变化不算内容更新');

    saved = store.saveHighlights(1, 'showA', [{ ...base[0], title: '标题一改' }], { final: false });
    assert.deepEqual(saved, { added: 0, changed: 1 }, '标题变化算 changed');

    saved = store.saveHighlights(1, 'showA', [{ ...base[0], title: '标题一改' }], { final: true });
    assert.deepEqual(saved, { added: 0, changed: 1 }, 'final 0→1 算 changed');
    saved = store.saveHighlights(1, 'showA', [{ ...base[0], title: '标题一改' }], { final: false });
    assert.deepEqual(saved, { added: 0, changed: 0 }, 'final MAX 不回退');

    const finalRows = store.db
      .prepare('SELECT hl_id, final FROM highlights WHERE rid = ? ORDER BY hl_id')
      .all(1);
    assert.deepEqual(finalRows.map((x) => [x.hl_id, x.final]), [['h1', 1], ['h2', 0]]);
    const marked = store.markHighlightsFinal(1, { ids: ['h2'] });
    assert.equal(marked, 1);
    assert.equal(
      store.db.prepare('SELECT final FROM highlights WHERE rid = ? AND hl_id = ?').get(1, 'h2').final,
      1
    );

    // 同一个原始 cst、不同到达 cst：hkey 必须命中同一条
    const ts = now - 5000;
    const ins = store.insertBatch([
      { rid: 9, uid: 1, txt: '同一句', kind: 'chat', cst: ts, cstRaw: ts, source: 'live' },
      { rid: 9, uid: 1, txt: '同一句', kind: 'chat', cst: ts + 2, cstRaw: ts, source: 'live' },
    ]);
    assert.equal(ins.inserted, 1, 'cstRaw 相同应只入一条');
    assert.equal(ins.dupes, 1);
  } finally {
    store.close();
    fs.rmSync(tmp, { force: true });
  }

  console.log('✓ highlights 12 项通过（status/streak/范围/added/changed/final ids/cstRaw）');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});