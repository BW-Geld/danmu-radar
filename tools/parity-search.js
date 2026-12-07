'use strict';
/**
 * 检索对拍：同一份库上跑 30 个固定用例，输出计数/前 50 个 id/分组/truncated。
 * 用法：node tools/parity-search.js <db-path> <out.json>
 * 不经过 /api/search（worker/缓存/超时都会干扰），直接进程内调用 analysis.search。
 */
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../server/db');
const analysis = require('../server/analysis');

const dbPath = process.argv[2];
const outPath = process.argv[3];
if (!dbPath || !outPath) {
  console.error('usage: node tools/parity-search.js <db> <out.json>');
  process.exit(2);
}

const store = new Store(dbPath, { readOnly: true });
const range = store.db.prepare('SELECT MIN(cst) AS a, MAX(cst) AS b FROM messages').get();
const max = Number(range.b);
const min = Number(range.a);
const DAY = 86400000;

const cases = [
  { label: '单字-哈', q: '哈' },
  { label: '单字-笑', q: '笑' },
  { label: '单字-溜', q: '溜' },
  { label: '2字高频-哈哈', q: '哈哈' },
  { label: '2字高频-笑死', q: '笑死' },
  { label: '2字高频-主播', q: '主播' },
  { label: '2字稀有-芜湖', q: '芜湖' },
  { label: '2字稀有-策划', q: '策划' },
  { label: '3字-真的假的', q: '真的假的' },
  { label: '4字-太真实了', q: '太真实了' },
  { label: '长词-这波操作真的很离谱', q: '这波操作真的很离谱' },
  { label: '英文-dd', q: 'dd' },
  { label: '数字-666', q: '666' },
  { label: '符号-？？？', q: '？？？' },
  { label: '0命中-zzzzqqqq', q: 'zzzzqqqq' },
  { label: '0命中-不存在的词', q: '不存在的词' },
  { label: 'rid-6979222-芜湖', q: '芜湖', rid: 6979222 },
  { label: 'rid-9999-哈哈', q: '哈哈', rid: 9999 },
  { label: 'rid-6979222-哈哈', q: '哈哈', rid: 6979222 },
  { label: '时间-7d-芜湖', q: '芜湖', from: max - 7 * DAY, to: max },
  { label: '时间-1d-哈哈', q: '哈哈', from: max - 1 * DAY, to: max },
  { label: '时间-30d-真的假的', q: '真的假的', from: max - 30 * DAY, to: max },
  { label: '时间-full-芜湖', q: '芜湖', from: min, to: max },
  { label: 'rid+时间-6979222-7d-哈哈', q: '哈哈', rid: 6979222, from: max - 7 * DAY, to: max },
  { label: 'cap-单字哈（高频）', q: '哈' },
  { label: 'cap-主播（高频）', q: '主播' },
  { label: '标点-逗号', q: '，' },
  { label: '混合-芜湖 哈哈', q: '芜湖 哈哈' },
  { label: '混合-斗鱼 主播', q: '斗鱼 主播' },
  { label: '最长词-直播间里最离谱的一次', q: '直播间里最离谱的一次' },
  { label: 'limit200-哈哈', q: '哈哈', limit: 200 },
  { label: 'limit200-offset20-哈哈', q: '哈哈', limit: 200, offset: 20 },
];

const out = [];
for (const c of cases) {
  analysis.clearCaches();
  const logs = [];
  const t0 = Date.now();
  let r;
  try {
    r = analysis.search(store, {
      q: c.q,
      limit: c.limit || 50,
      offset: c.offset || 0,
      synonym: 1,
      cooccur: 1,
      rid: c.rid,
      from: c.from,
      to: c.to,
      log: (m) => logs.push(String(m)),
    });
  } catch (err) {
    out.push({ ...c, error: err.message });
    continue;
  }
  out.push({
    label: c.label,
    q: c.q,
    rid: c.rid || 0,
    from: c.from || 0,
    to: c.to || 0,
    counts: r.counts,
    total: r.total,
    truncated: !!r.truncated,
    limit: c.limit || 50,
    offset: c.offset || 0,
    shown: r.shown,
    took: Date.now() - t0,
    ids: (r.rows || []).map((x) => x.id),
    groups: (r.groups || []).map((g) => ({ rid: Number(g.rid), n: Number(g.n) })),
    cooccur: (r.cooccurTerms || []).map((x) => x.term),
    logs,
  });
  const o = out[out.length - 1];
  console.log(
    `${String(o.label).padEnd(26)} total=${String(o.total).padStart(6)} e/s/c=${o.counts ? `${o.counts.exact}/${o.counts.synonym}/${o.counts.cooccur}` : '-'} ids=${o.ids.length} groups=${o.groups.length} trunc=${o.truncated ? 1 : 0} ${o.took}ms`
  );
}

store.close();
fs.writeFileSync(outPath, JSON.stringify({ dbPath, range: { min, max }, cases: out }, null, 1), 'utf8');
console.log(`wrote ${outPath} cases=${out.length}`);
