'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const { Store } = require('../server/db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-dupes-'));
const dbPath = path.join(dir, 't.db');
const store = new Store(dbPath);
const rows = [];
for (let i = 0; i < 50; i++) {
  rows.push({ rid: 1, uid: String(1000 + (i % 7)), nn: 'u' + (i % 7), txt: '啊啊啊啊' + i, cst: Date.now(), kind: 'chat', reason: 'replay', delta: 1 });
}

// 强迫 fTotalMs > 200：第一次取基准时间，之后每次加 300ms 假偏移。
const realNow = process.hrtime.bigint.bind(process.hrtime);
let calls = 0;
process.hrtime.bigint = () => {
  const v = realNow();
  calls++;
  return calls > 1 ? v + 300_000_000n : v;
};
let n = 0;
try {
  n = store.insertDupes(rows); // 慢路径：曾因 delMs 未定义抛 ReferenceError
} finally {
  process.hrtime.bigint = realNow;
}
assert.strictEqual(n, rows.length, 'insertDupes 返回值');
const cnt = store.db.prepare('SELECT COUNT(*) AS c FROM dupes').get().c;
assert.strictEqual(Number(cnt), rows.length, 'dupes 表行数');
store.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`✓ 慢路径不抛 ReferenceError，dupes 落库 ${cnt} 行`);
