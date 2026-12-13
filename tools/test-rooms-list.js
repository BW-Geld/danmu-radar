'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { Store } = require('../server/db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-rooms-'));
const dbPath = path.join(dir, 't.db');
const store = new Store(dbPath);
try {
  const insRoom = store.db.prepare(
    'INSERT INTO rooms (rid, name, status, added_at, auto_start) VALUES (?, ?, ?, ?, 1)'
  );
  insRoom.run(1, 'A', 'live', 1);
  insRoom.run(2, 'B', 'live', 2);
  const insMsg = store.db.prepare(
    'INSERT INTO messages (rid, uid, nn, txt, ntxt, cst, kind, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  store.db.exec('BEGIN');
  for (let i = 0; i < 100000; i++) {
    const rid = i % 2 ? 1 : 2;
    insMsg.run(rid, 'u' + (i % 1000), 'n', '弹幕' + i, '弹幕' + i, 1700000000000 + i, 'chat', 'live');
  }
  store.db.exec('COMMIT');

  const rows = store.listRooms();
  assert.strictEqual(rows.length, 2, '应返回 2 个房间');
  assert(!('stored' in rows[0]), 'listRooms 不应再返回 stored（每行全表计数子查询）');
  const t0 = process.hrtime.bigint();
  for (let k = 0; k < 3; k++) store.listRooms();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 3;
  assert(ms < 50, `listRooms 平均应 <50ms，实际 ${ms.toFixed(1)}ms`);
  console.log(`OK listRooms rows=${rows.length} avg=${ms.toFixed(2)}ms`);
} finally {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
