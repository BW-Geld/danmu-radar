'use strict';

/**
 * 共现词剔除分支的 fixture：
 * 造一个「窗口里很常见、背景语料里很少」的伪共现词，真实命中 6,800（>5,000），
 * 用小 cap 强制触发截断，断言它被剔除、total 不膨胀、不走回退、日志带「词(命中数)」。
 */

process.env.DANMU_SEARCH_HITS_CAP = '100';

const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../server/db');
const analysis = require('../server/analysis');

const dir = path.join(__dirname, '..', '.tmp');
fs.mkdirSync(dir, { recursive: true });
const dbPath = path.join(dir, `test-cooccur-${process.pid}.db`);

let failures = 0;
function ok(name, cond, extra = '') {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name} ${extra}`);
  }
}

try {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
  }
  const store = new Store(dbPath);
  const now = Date.now();
  const rows = [];
  // 最近 4,000 条背景语料：不含伪共现词，所以窗口里的它会显得很「相关」
  for (let i = 0; i < 4000; i++) {
    rows.push({ rid: 1, roomName: 'fixture', uid: String(i % 100), nn: `u${i % 100}`, txt: '哈哈 日常 聊天', cst: now - 120_000 + i, level: 1 });
  }
  // 查询词的邻域：10 条查询命中 + 800 条伪共现词（落在 ±90s 窗口里）
  for (let i = 0; i < 800; i++) {
    rows.push({ rid: 1, roomName: 'fixture', uid: String(2000 + (i % 30)), nn: `h${i % 30}`, txt: '为本场 随便说说', cst: now - 20_000 + i * 10, level: 1 });
  }
  for (let i = 0; i < 10; i++) {
    rows.push({ rid: 1, roomName: 'fixture', uid: '777', nn: 'q', txt: '芜湖 加油', cst: now - 15_000 + i * 100, level: 1 });
  }
  // 更早的 6,000 条伪共现词：让全库真实命中达到 6,800（超过 5,000 阈值），但不在背景样本里
  for (let i = 0; i < 6000; i++) {
    rows.push({ rid: 1, roomName: 'fixture', uid: String(3000 + (i % 30)), nn: `o${i % 30}`, txt: '为本场 随便说说', cst: now - 7_200_000 + i, level: 1 });
  }
  store.insertBatch(rows);
  store.db.exec('ANALYZE');

  const logs = [];
  const t0 = Date.now();
  const res = analysis.search(store, { q: '芜湖', limit: 5, log: (m) => logs.push(String(m)) });
  const ms = Date.now() - t0;
  const joined = logs.join('\n');

  ok('查询返回 ok', res && res.ok, JSON.stringify(res && res.error));
  ok('total 只剩精确命中 10', res && res.total === 10, `total=${res && res.total}`);
  ok('没有退回四遍精确路径', !joined.includes('回退精确路径'), joined);
  ok('日志记录了剔除与命中数', /剔除/.test(joined) && /为本场\(\s*6800\s*\)/.test(joined), joined);
  ok('最终没有残留共现词', Array.isArray(res.cooccurTerms) && res.cooccurTerms.length === 0, JSON.stringify(res.cooccurTerms));
  console.log(`  · 耗时 ${ms}ms`);
  console.log('  · 日志：' + joined.replace(/\n/g, ' | ').slice(0, 400));

  store.close();
} finally {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
  }
}
console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
