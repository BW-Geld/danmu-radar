'use strict';

/**
 * 检索 worker：把整条检索流水线（取行 → 强相关挖掘 → 物化计数/分组 → 组装）搬离主线程。
 *
 * 为什么整条搬：强相关挖掘是纯 JS 计算，实测 +2.7–3.5 秒，只搬 SQL 的话挖掘仍在主线程，
 * 主线程照样被堵满。这里直接复用 `analysis.search()`，保证结果与进程内调用完全一致。
 *
 * 连接是只读的：worker 不建表、不迁移、不写库；`temp.hits` 是 TEMP 表，不落主库。
 * 每个请求都是一次短事务（analysis.search 内部没有显式 BEGIN），不跨请求持有事务，
 * 避免重演「长读事务挡住 WAL checkpoint」。
 */

const { parentPort, workerData } = require('node:worker_threads');
const { Store } = require('./db');
const analysis = require('./analysis');
const { buildCsv } = require('./csv');
const { normalize } = require('./text');
const lexicon = require('./lexicon');

let store;
const DBG = process.env.DANMU_SEARCH_DEBUG === '1';
try {
  store = new Store(workerData.dbPath, { readOnly: true });
} catch (err) {
  parentPort.postMessage({ type: 'fatal', error: err.message });
  throw err;
}
if (DBG) {
  console.warn('[检索+dbg] store opened');
  setInterval(() => console.warn('[检索+dbg] alive'), 2000).unref?.();
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  // worker 是独立 Store，主线程的 _ftsReady 不会自动传过来；每次派发带上。
  if (typeof msg.ftsReady === 'boolean') store._ftsReady = msg.ftsReady;
  if (DBG) console.warn(`[检索+dbg] got ${msg.type} id=${msg.id}`);

  if (msg.type === 'search') {
    try {
      // 测试钩子：同步忙等，才能真正拖住紧随其后的同步 analysis.search。
      // 只在测试进程里生效，生产消息带 stallMs 也不会理。
      const stallMs = Number(msg.stallMs || (msg.payload && msg.payload.stallMs) || 0);
      if (workerData.test && stallMs > 0) {
        const until = Date.now() + stallMs;
        while (Date.now() < until) {
          /* busy wait */
        }
      }
      if (workerData.test && msg.payload && msg.payload.simulateBusy) {
        const e = new Error('database is locked');
        e.code = 'SQLITE_BUSY';
        throw e;
      }
      if (DBG) console.warn(`[检索+dbg] exec search q=${msg.payload && msg.payload.q}`);
      const result = analysis.search(store, {
        ...msg.payload,
        log: (m) => console.warn(String(m).startsWith('[检索]') ? m : `[检索] ${m}`),
      });
      if (DBG) console.warn(`[检索+dbg] done total=${result && result.total}`);
      parentPort.postMessage({ id: msg.id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({
        id: msg.id,
        ok: false,
        error: err.message,
        code: String(err.errcode || err.code || ''),
      });
    }
    return;
  }

  if (msg.type === 'export') {
    try {
      const p = msg.params || {};
      let rows;
      if (p.kind === 'search') {
        const exact = normalize(p.q || '');
        const syn = p.synonym === false ? [] : lexicon.synonymsOf(p.q || '');
        const terms = [exact, ...syn.map((w) => normalize(w)).filter((n) => n && n !== exact)];
        rows = store.searchMessages(terms, {
          rid: p.rid || null,
          from: p.from || null,
          to: p.to || null,
          limit: 50000,
          cap: 50000,
        });
        for (const r of rows) r.hitType = normalize(r.txt).includes(exact) ? '精确' : '同义';
      } else {
        rows = store.userMessages(p.uid, { limit: 200000, cap: 200000 });
      }
      // CSV 在 worker 里拼好整份回传：主线程不再持 20 万行对象，也不再自己做转义。
      parentPort.postMessage({ id: msg.id, ok: true, result: { count: rows.length, csv: buildCsv(rows) } });
    } catch (err) {
      parentPort.postMessage({
        id: msg.id,
        ok: false,
        error: err.message,
        code: String(err.errcode || err.code || ''),
      });
    }
    return;
  }

  if (msg.type === 'invalidate') {
    analysis.clearCaches();
    parentPort.postMessage({ type: 'invalidated', id: msg.id });
  }
});

parentPort.postMessage({ type: 'ready', pid: process.pid });