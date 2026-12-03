'use strict';

// 按日期清理的回归：区间计数、单房间 flood 隔离、空房间归零、尾部清理、取消。
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/db');

const dbPath = path.join(os.tmpdir(), `danmu-prune-range-${process.pid}.db`);
const store = new Store(dbPath);

function ts(y, mo, d, h, mi) {
  return new Date(y, mo - 1, d, h, mi).getTime();
}
function add(rid, cst, txt, uid = 'u' + rid) {
  store.db
    .prepare('INSERT INTO messages (rid, uid, nn, txt, ntxt, kind, cst, hkey) VALUES (?,?,?,?,?,?,?,?)')
    .run(rid, uid, '甲', txt, txt, 'chat', cst, `${rid}|${cst}|${txt}`);
}
function flood(rid, start, phrase) {
  store.db
    .prepare(
      'INSERT INTO flood_events (rid, event_start, phrase, stem, room_name, msg_count, user_count, dur_ms, topic, first_uid, first_nn, first_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    )
    .run(rid, start, phrase, phrase, '房' + rid, 1, 1, 1000, 'chat', 'u' + rid, '甲', start, start);
}

const d1 = ts(2026, 8, 1, 20, 0);
const d2 = ts(2026, 8, 2, 20, 0);
const d3 = ts(2026, 8, 3, 20, 0);
for (const rid of [601, 602, 603, 701]) {
  store.db.prepare('INSERT OR REPLACE INTO rooms (rid,name,added_at,msg_count,last_msg_at) VALUES (?,?,?,?,?)').run(rid, '房' + rid, d1, 1, rid === 603 ? d2 : d1);
}
add(601, d1, '第一天');
add(601, d2, '第二天');
add(601, d3, '第三天');
add(602, d2, '另一房');
add(603, d2, '空房');
flood(601, d2, '房一潮');
flood(602, d2, '房二潮');
flood(601, d3, '房一第三天');

async function main() {
try {
  const pv = store.previewRange({ from: d2, to: d2 + 24 * 3600 * 1000 - 1, rid: 0 });
  assert.strictEqual(pv.total, 3, '区间总数');
  assert.strictEqual(store.previewRange({ from: d2, to: d2 + 24 * 3600 * 1000 - 1, rid: 601 }).total, 1);

  const out = await store.pruneRange({ from: d2, to: d2 + 24 * 3600 * 1000 - 1, rid: 601, floodMode: 'overlap' });
  assert.strictEqual(out.removed, 1);
  assert.strictEqual(store.db.prepare('SELECT COUNT(*) n FROM messages WHERE rid=601').get().n, 2);
  assert.strictEqual(store.db.prepare('SELECT COUNT(*) n FROM messages WHERE rid=602').get().n, 1);
  assert.strictEqual(store.db.prepare('SELECT COUNT(*) n FROM flood_events WHERE rid=601 AND event_start=?').get(d2).n, 0);
  assert.strictEqual(store.db.prepare('SELECT COUNT(*) n FROM flood_events WHERE rid=602 AND event_start=?').get(d2).n, 1, '他房潮事件不能被清');

  const empty = await store.pruneRange({ from: d2, to: d2 + 24 * 3600 * 1000 - 1, rid: 603, floodMode: 'none' });
  assert.strictEqual(empty.removed, 1);
  assert.strictEqual(store.db.prepare('SELECT msg_count FROM rooms WHERE rid=603').get().msg_count, 0);
  assert.strictEqual(store.db.prepare('SELECT last_msg_at FROM rooms WHERE rid=603').get().last_msg_at, null);

  // 尾部：601 的 d3 也删掉；只清 601 的事件，602 的事件保留
  const tail = await store.pruneRange({ from: d3, to: Date.now(), rid: 601, floodMode: 'tail' });
  assert.strictEqual(tail.removed, 1);
  assert.strictEqual(store.db.prepare('SELECT COUNT(*) n FROM flood_events WHERE rid=601 AND event_start>=?').get(d3).n, 0);
  assert.strictEqual(store.db.prepare('SELECT COUNT(*) n FROM flood_events WHERE rid=602').get().n, 1);

  // 取消：第一轮删除后停止，剩余行还在
  for (let i = 0; i < 30; i++) add(701, d2 + i, '取消' + i, 'u7');
  const stopped = await store.pruneRange({
    from: d2,
    to: d2 + 60 * 1000,
    rid: 701,
    floodMode: 'none',
    shouldStop: () => true,
  });
  assert.strictEqual(stopped.stopped, true);
  assert.strictEqual(store.db.prepare('SELECT COUNT(*) n FROM messages WHERE rid=701').get().n, 30, '取消后应剩数据');

  console.log('test-prune-range OK');
} finally {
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
}
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});