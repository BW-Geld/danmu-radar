'use strict';

/**
 * 0.7.0 S2：FTS 新旧路径对拍。
 *
 * 同一个库、同一批查询，分别用 DANMU_FTS=0（旧 instr）和 1（bigram FTS）跑
 * analysis.search，比较 counts / total / rows.id / groups / cooccurTerms。
 *
 * 用法：
 *   node tools\test-fts-parity.js --db .tmp\s1-fts.db
 */

const path = require('path');
// 对拍只比较 FTS 与 instr 的底层结果；占比闸门只在 FTS 路径生效，
// 这里显式关闭，避免闸门差异盖住真正的 FTS 回归。闸门由 test-cooc-sampling 覆盖。
if (!process.env.DANMU_COOC_MAX_SHARE) process.env.DANMU_COOC_MAX_SHARE = '1';
if (!process.env.DANMU_COOC_MAX_HITS) process.env.DANMU_COOC_MAX_HITS = '999999999';
const { Store } = require('../server/db');
const analysis = require('../server/analysis');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const KNOWN = ['芜湖', '主播', '为本场', '太真实了', '背锅位', '哈哈', '笑死', '真的假的', '弹幕', '不打了'];

function buildQueries(store) {
  const pool = [];
  const rows = store.db
    .prepare('SELECT ntxt FROM messages WHERE length(ntxt) BETWEEN 6 AND 24 ORDER BY (id*104729)%999983 LIMIT 600')
    .all();
  for (const r of rows) {
    const t = String(r.ntxt);
    for (let i = 0; i + 1 < t.length; i += 3) {
      pool.push(t.slice(i, i + 2));
      if (i + 3 <= t.length) pool.push(t.slice(i, i + 3));
      if (i + 4 <= t.length) pool.push(t.slice(i, i + 4));
    }
  }
  const uniq = [...new Set([...KNOWN, ...pool])];
  const base = uniq.slice(0, 52);
  const extra = uniq.slice(52, 72);
  return { base, extra, all: [...base, ...extra] };
}

const FALLBACK = ['？？？', '🎉🎉', 'abc', 'ABC', 'ＡＢＣ', '哈', '6', '💩💩'];

function run(store, opts, ftsOn) {
  process.env.DANMU_FTS = ftsOn ? '1' : '0';
  store._ftsReady = ftsOn;
  analysis.clearCaches();
  return analysis.search(store, opts);
}

function keyCounts(c) {
  return JSON.stringify(c);
}
function keyGroups(g) {
  return JSON.stringify(
    (g || []).map((x) => [x.rid, x.txt, x.n, x.uidCount, x.first, x.last])
  );
}
function keyRows(rows) {
  return JSON.stringify((rows || []).map((r) => r.id));
}
function keyCooc(c) {
  return JSON.stringify((c || []).map((x) => [x.term, x.count]).sort());
}

function compare(q, a, b) {
  const diffs = [];
  if (keyCounts(a.counts) !== keyCounts(b.counts)) diffs.push(`counts ${keyCounts(a.counts)} != ${keyCounts(b.counts)}`);
  if (a.total !== b.total) diffs.push(`total ${a.total} != ${b.total}`);
  if (keyRows(a.rows) !== keyRows(b.rows)) diffs.push('rows.id');
  if (keyGroups(a.groups) !== keyGroups(b.groups)) diffs.push('groups');
  if (keyCooc(a.cooccurTerms) !== keyCooc(b.cooccurTerms)) diffs.push('cooccurTerms');
  return { q, diffs, oldMs: a.took, newMs: b.took };
}

function main() {
  const dbPath = path.resolve(String(arg('db', path.join(__dirname, '..', '.tmp', 's1-fts.db'))));
  const limit = Number(arg('limit', 50));
  const store = new Store(dbPath);
  const { base, extra, all } = buildQueries(store);

  const results = [];
  for (const q of all) {
    const a = run(store, { q, limit, cooccur: true, synonym: true }, false);
    const b = run(store, { q, limit, cooccur: true, synonym: true }, true);
    results.push(compare(q, a, b));
  }
  for (const q of FALLBACK) {
    const a = run(store, { q, limit, cooccur: true, synonym: true }, false);
    const b = run(store, { q, limit, cooccur: true, synonym: true }, true);
    results.push(compare(`fallback:${q}`, a, b));
  }

  const bad = results.filter((r) => r.diffs.length);
  const oldMs = results.filter((r) => r.oldMs > 0).map((r) => r.oldMs).sort((x, y) => x - y);
  const newMs = results.filter((r) => r.newMs > 0).map((r) => r.newMs).sort((x, y) => x - y);
  const med = (arr) => (arr.length ? arr[Math.floor(arr.length / 2)] : 0);
  const out = {
    db: dbPath,
    rows: Number(store.db.prepare('SELECT COUNT(*) c FROM messages').get().c),
    total: results.length,
    base: base.length,
    extra: extra.length,
    fallback: FALLBACK.length,
    bad: bad.length,
    badRows: bad.slice(0, 10),
    oldMs: { median: med(oldMs), max: oldMs[oldMs.length - 1] || 0 },
    newMs: { median: med(newMs), max: newMs[newMs.length - 1] || 0 },
  };
  console.log(JSON.stringify(out));
  store.close();
  process.exitCode = bad.length ? 1 : 0;
}

main();
