'use strict';

/**
 * 统计 worker：只读打开数据库，算完把结果发回主线程。
 * 主线程永远不跑这几条全表聚合——冷页时它们能占 40 秒以上。
 */

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { Store } = require('./db');

const { dbPath, mode, needRooms } = workerData || {};
let store = null;

function timed(fn) {
  const s = process.hrtime.bigint();
  const v = fn();
  return { v, ms: Number(process.hrtime.bigint() - s) / 1e6 };
}

try {
  store = new Store(dbPath, { readOnly: true });
  const file = dbPath;
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const wal = `${file}-wal`;
  const walSize = fs.existsSync(wal) ? fs.statSync(wal).size : 0;
  const todaySql =
    "SELECT COUNT(*) AS n FROM messages WHERE cst >= strftime('%s','now','localtime','start of day','utc') * 1000";

  let out;
  if (mode === 'split') {
    const a = timed(() => store.db.prepare('SELECT COUNT(*) AS total FROM messages').get());
    const b = timed(() => store.db.prepare('SELECT COUNT(DISTINCT uid) AS users FROM messages').get());
    const c = timed(() => store.db.prepare('SELECT MIN(cst) AS first, MAX(cst) AS last FROM messages').get());
    const t = timed(() => store.db.prepare(todaySql).get());
    out = {
      total: Number(a.v.total) || 0,
      users: Number(b.v.users) || 0,
      first: Number(c.v.first) || 0,
      last: Number(c.v.last) || 0,
      today: Number(t.v.n) || 0,
      dbBytes: size + walSize,
      impl: 'split',
      durMs: a.ms + b.ms + c.ms + t.ms,
    };
  } else {
    const m = timed(() =>
      store.db
        .prepare('SELECT COUNT(*) AS total, COUNT(DISTINCT uid) AS users, MIN(cst) AS first, MAX(cst) AS last FROM messages')
        .get()
    );
    const t = timed(() => store.db.prepare(todaySql).get());
    out = {
      total: Number(m.v.total) || 0,
      users: Number(m.v.users) || 0,
      first: Number(m.v.first) || 0,
      last: Number(m.v.last) || 0,
      today: Number(t.v.n) || 0,
      dbBytes: size + walSize,
      impl: 'merged',
      durMs: m.ms + t.ms,
    };
  }
  if (needRooms) {
    try {
      const r0 = process.hrtime.bigint();
      out.rooms = store.messageRoomSummary({ fresh: true });
      out.roomsMs = Math.round(Number(process.hrtime.bigint() - r0) / 1e6);
    } catch (err) {
      out.roomsError = err.message;
    }
  }
  parentPort.postMessage({ ok: true, stats: out });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message });
} finally {
  try {
    if (store) store.close();
  } catch {
    /* ignore */
  }
}
