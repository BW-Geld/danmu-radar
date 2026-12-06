'use strict';

/**
 * 检索物化（temp.hits）自测：验证两条路径的计数、分组、互斥语义完全一致。
 *
 * 背景：检索的 WHERE 是 instr(ntxt, ?) > 0，走不了索引；原来计数扫一遍、
 * 分组的两条 SQL 各扫一遍。改成「一次扫进 temp.hits，后续读临时表」后，
 * 最怕的是计数/分组静默变化，所以这里用合成语料逐条比。
 *
 *   node tools/test-search-hits.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../server/db');

const DB = path.join(__dirname, '..', 'data', 'test-search-hits.db');
for (const f of [DB, DB + '-wal', DB + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);

const store = new Store(DB);
store.open();

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const RID = 910001;
const ROOM = '合成检索房';
store.upsertRoom({ rid: RID, name: ROOM, owner: 'tester', owner_uid: '1', status: 'live' });

const base = Date.now() - 3600 * 1000;
const rows = [
  // 只命中精确词
  { txt: 'aa', cst: base + 0 },
  // 只命中同义词
  { txt: 'bb', cst: base + 1000 },
  // 同时命中精确词与同义词：按互斥只算 exact，不能再算一次 synonym
  { txt: 'aa bb', cst: base + 2000 },
  // 只命中强相关词
  { txt: 'cc', cst: base + 3000 },
].map((r, i) => ({
  rid: RID,
  roomName: ROOM,
  uid: String(200000 + i),
  nn: `观众${i}`,
  txt: r.txt,
  cst: r.cst,
  level: 10,
  kind: 'chat',
}));
store.insertBatch(rows);

const terms = ['aa', 'bb', 'cc'];
const args = { exact: 'aa', synonyms: ['bb'], cooccur: ['cc'] };

// ---------------------------------------------------------------- 计数
const oldCounts = store.countSearchTerms(args);
check(
  '旧路径计数：{exact:2, synonym:1, cooccur:1}',
  oldCounts.exact === 2 && oldCounts.synonym === 1 && oldCounts.cooccur === 1,
  JSON.stringify(oldCounts)
);
check(
  '同时含 exact+synonym 的行只算一次（exact=2，不是 3）',
  oldCounts.exact === 2,
  `exact=${oldCounts.exact}`
);

const built = store.buildHits(terms, {});
check('buildHits 未截断', built.truncated === false, `n=${built.n}`);
const newCounts = store.countSearchTerms({ ...args, hits: true });
check(
  '物化路径计数与旧路径完全相等',
  JSON.stringify(oldCounts) === JSON.stringify(newCounts),
  JSON.stringify(newCounts)
);

// ---------------------------------------------------------------- 分组
const oldGroups = store.groupByTerms(terms, { limit: 20 });
const newGroups = store.groupByTerms(terms, { limit: 20, hits: true });
const sig = (gs) => gs.map((g) => `${g.stem}|${g.n}|${g.users}|${g.first}|${g.last}`);
check(
  '物化路径分组与旧路径完全相等',
  JSON.stringify(sig(oldGroups)) === JSON.stringify(sig(newGroups)),
  `旧 ${oldGroups.length} 组 / 新 ${newGroups.length} 组`
);

// ---------------------------------------------------------------- 边界
const empty = store.buildHits([], {});
check('空词表返回 0 条', empty.n === 0 && !empty.truncated);
const emptyCounts = store.countSearchTerms({ ...args, hits: true });
check(
  '空词表下计数为 0（临时表存在，不报 no such table）',
  emptyCounts.exact === 0 && emptyCounts.synonym === 0 && emptyCounts.cooccur === 0,
  JSON.stringify(emptyCounts)
);

const capped = store.buildHits(terms, { cap: 2 });
check('命中超上限时 truncated=true（由调用方回退）', capped.truncated === true, `n=${capped.n}`);
const cappedCounts = store.countSearchTerms(args);
check(
  '回退后旧路径仍是精确值',
  JSON.stringify(cappedCounts) === JSON.stringify(oldCounts),
  JSON.stringify(cappedCounts)
);

store.dropHits();
const left = store.db.prepare("SELECT name FROM sqlite_temp_master WHERE name = 'hits'").all();
check('dropHits 后临时表不存在', left.length === 0);

// 同文不同行的弹幕是两条独立消息，计数应各算一次
store.insertBatch([
  {
    rid: RID,
    roomName: ROOM,
    uid: '299999',
    nn: '同文者',
    txt: 'aa',
    cst: base + 4000,
    level: 10,
    kind: 'chat',
  },
]);
const afterDup = store.countSearchTerms(args);
check(
  '同文但不同行，计数各算各的（exact 3）',
  afterDup.exact === 3,
  JSON.stringify(afterDup)
);

store.close();
for (const f of [DB, DB + '-wal', DB + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);