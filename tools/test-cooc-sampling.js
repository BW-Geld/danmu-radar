'use strict';

/**
 * 0.7.2 共现抽样回归：
 * 1) hits 路径按 (cst,id) 等距取首/中/尾；
 * 2) messages 回退路径也等距（单趟窗口 + 递归位置）；
 * 3) 高频共现词占比闸门用全库真实命中数：伪共现词全库 6800、窗口内只出现几十次，
 *    在未超 cap、未走回退循环的路径下也必须被剔除。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/db');
const fts = require('../server/fts');

delete process.env.DANMU_COOC_MAX_SHARE; // 走默认 0.4
process.env.DANMU_FTS = '1';
const analysis = require('../server/analysis');

const dbPath = path.join(os.tmpdir(), `danmu-cooc-sampling-${process.pid}-${Date.now()}.db`);
let failed = 0;
function ok(name, cond, extra = '') {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failed++;
    console.log(`  ✗ ${name} ${extra}`);
  }
}

const store = new Store(dbPath);
try {
  const now = Date.now();
  const base = now - 1000000;
  const rows = [];
  // 房间 1：4000 条背景，给 roomSample/bg 提供语料；都在查询窗口 90 秒之外
  for (let i = 0; i < 4000; i++) {
    rows.push({ rid: 1, uid: String(i % 100), nn: `bg${i % 100}`, txt: '日常 聊天', cst: base + i, level: 1 });
  }
  // 20 条精确命中，全部落在同一小段时间
  for (let i = 0; i < 20; i++) {
    rows.push({ rid: 1, uid: '777', nn: 'q', txt: '芜湖', cst: now - 15000 + i * 100, level: 1 });
  }
  // 窗口内只出现 30 条伪共现词
  for (let i = 0; i < 30; i++) {
    rows.push({ rid: 1, uid: '888', nn: 'w', txt: '为本场', cst: now - 14500 + i * 100, level: 1 });
  }
  // 房间 2：其余 6770 条，离房间 1 的窗口很远，只计入全库真实命中数
  for (let i = 0; i < 6770; i++) {
    rows.push({ rid: 2, uid: '999', nn: 'far', txt: '为本场', cst: now - 10000000 + i, level: 1 });
  }
  store.insertBatch(rows);
  fts.ensure(store.db);
  for (;;) {
    const r = fts.buildStep(store.db, { batch: 5000 });
    if (r.done || !r.rows) break;
  }
  store._ftsReady = true;
  analysis.clearCaches();

  const parityTerms = ['芜湖', '为本场', '为本', '本场'];
  const ftsCounts = store.countTermsFts(parityTerms, {});
  const instrCounts = store.countTerms(parityTerms, {});
  ok(
    'countTermsFts 与 instr 对 2/3 字词和筛选计数一致',
    JSON.stringify(ftsCounts) === JSON.stringify(instrCounts) &&
      JSON.stringify(store.countTermsFts(parityTerms, { rid: 2 })) ===
        JSON.stringify(store.countTerms(parityTerms, { rid: 2 })),
    JSON.stringify({ ftsCounts, instrCounts, ftsRid2: store.countTermsFts(parityTerms, { rid: 2 }) })
  );
  const rangeCases = [
    { from: base, to: now },
    { rid: 1, from: base, to: now },
  ];
  for (const range of rangeCases) {
    const a = store.countTermsFts(parityTerms, range);
    const b = store.countTerms(parityTerms, range);
    ok(
      `countTermsFts 与 instr 在 ${range.rid ? 'rid+' : ''}from/to 下计数一致`,
      JSON.stringify(a) === JSON.stringify(b),
      JSON.stringify({ range, fts: a, instr: b })
    );
  }
  ok(
    'tokenless 词（单字/纯标点）返回 null',
    ['哈', '！', '', null].every((t) => store.countTermsFts([t]) === null),
    JSON.stringify(['哈', '！', '', null].map((t) => store.countTermsFts([t])))
  );
  store._ftsReady = false;
  const notReady = store.countTermsFts(['为本场']);
  const unionNotReady = store.countFtsUnion(['为本场']);
  store._ftsReady = true;
  ok(
    '_ftsReady!==true 时返回 null',
    notReady === null && unionNotReady === null,
    JSON.stringify({ notReady, unionNotReady })
  );

  const dailyUnion = store.countFtsUnion(['日常', '聊天'], {});
  const dailySum = store.countTermsFts(['日常', '聊天'], {}).reduce((a, x) => a + x.n, 0);
  ok(
    '两个共现词落在同一行时，并集小于求和',
    dailyUnion === 4000 && dailySum === 8000 && dailyUnion < dailySum,
    JSON.stringify({ union: dailyUnion, sum: dailySum })
  );
  const unionRid = store.countFtsUnion(['为本场', '为本'], { rid: 2 });
  const unionRange = store.countFtsUnion(['为本场', '为本'], { from: base, to: now });
  const sumRid = store.countTermsFts(['为本场', '为本'], { rid: 2 }).reduce((a, x) => a + x.n, 0);
  const sumRange = store.countTermsFts(['为本场', '为本'], { from: base, to: now }).reduce((a, x) => a + x.n, 0);
  ok(
    '并集在 rid/from/to 筛选下同样去重',
    unionRid === 6770 && sumRid === 13540 && unionRange === 30 && sumRange === 60,
    JSON.stringify({ unionRid, sumRid, unionRange, sumRange })
  );
  ok(
    '并集遇到 tokenless 词返回 null',
    store.countFtsUnion(['哈', '为本场']) === null,
    JSON.stringify(store.countFtsUnion(['哈', '为本场']))
  );

  const logs = [];
  const res = analysis.search(store, {
    q: '芜湖',
    limit: 50,
    synonym: false,
    cooccur: true,
    log: (m) => logs.push(String(m)),
  });
  ok('查询本身命中 20 条精确结果', res.counts.exact === 20, JSON.stringify(res.counts));
  ok(
    '全库 6800 次的伪共现词在未超 cap 时被占比闸门剔除',
    res.total === 20 &&
      res.counts.cooccur === 0 &&
      res.cooccurTerms.length === 0 &&
      logs.some((l) => /高频共现词占比/.test(l)) &&
      logs.some((l) => /剔除高频强相关词/.test(l) && /本场\(6800\)|为本\(6800\)/.test(l)),
    JSON.stringify({ total: res.total, counts: res.counts, cooc: res.cooccurTerms, logs })
  );
  ok(
    '未经 truncated 回退循环（不是靠回退才剔掉）',
    !logs.some((l) => /命中超过上限|append 新增/.test(l)),
    logs.join(' | ')
  );

  // hits 路径：首/中/尾
  store.db.exec('CREATE TEMP TABLE hits (id INTEGER, rid INTEGER, cst INTEGER)');
  const ins = store.db.prepare('INSERT INTO hits VALUES (?, ?, ?)');
  for (let i = 1; i <= 100; i++) ins.run(i, 7, i * 10);
  const picked = store.sampleHits(7, 3, { useHits: true });
  ok(
    'sampleHits hits 路径按首/中/尾等距抽取',
    picked.map((x) => x.id).join(',') === '1,50,100',
    JSON.stringify(picked.map((x) => x.id))
  );
  store.db.exec('DROP TABLE temp.hits');

  // messages 回退路径：同一条件按 (cst,id) 升序等距，验证单趟 SQL 的位置计算
  const pickedMsgs = store.sampleHits(1, 3, { terms: ['日常'], useHits: false });
  ok(
    'sampleHits messages 回退路径按首/中/尾等距抽取',
    pickedMsgs.length === 3 &&
      pickedMsgs[0].cst === base &&
      pickedMsgs[1].cst === base + 1999 &&
      pickedMsgs[2].cst === base + 3999,
    JSON.stringify(pickedMsgs)
  );
} finally {
  store.close();
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(dbPath + suffix, { force: true });
    } catch {
      /* ignore */
    }
  }
}

console.log(failed ? `${failed} 项失败` : '12 项通过');
process.exitCode = failed ? 1 : 0;
