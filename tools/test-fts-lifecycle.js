'use strict';

/**
 * 0.7.2 索引生命周期回归：
 * 删房 / 删录播 / 回填 ntxt / applyTopicRows 后 fts.verify() 必须 indexed===messages，
 * 且改写/删除的行在 fts_bg 里不能留下旧词项。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/db');
const fts = require('../server/fts');

const dbPath = path.join(os.tmpdir(), `danmu-fts-lifecycle-${process.pid}-${Date.now()}.db`);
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
  const now = 1800000000000;
  store.insertBatch([
    { rid: 1, uid: '1', nn: 'a', txt: 'alpha one', cst: now, kind: 'chat' },
    { rid: 1, uid: '2', nn: 'b', txt: 'alpha two', cst: now + 1, kind: 'chat' },
    { rid: 2, uid: '3', nn: 'c', txt: 'beta three', cst: now + 2, kind: 'chat' },
    { rid: 9, uid: '4', nn: 'd', txt: 'vod clip', cst: now + 3, kind: 'chat', source: 'vod', ext: 'vod:show1:1' },
  ]);
  store.db
    .prepare(
      `INSERT INTO highlights (rid, hl_id, show_id, title, summary, descr, start_ms, end_ms, heat, final, first_seen, last_seen)
       VALUES (1, 'h1', 's1', 't', '', '', ?, 0, 0, 0, ?, ?)`
    )
    .run(now, now, now);
  fts.ensure(store.db);
  for (;;) {
    const r = fts.buildStep(store.db, { batch: 2 });
    if (r.done || !r.rows) break;
  }
  let v = fts.verify(store.db);
  ok('初始 verify 一致', v.ok && v.indexed === v.messages, JSON.stringify(v));

  const rowId = Number(store.db.prepare("SELECT id FROM messages WHERE txt = 'alpha one'").get().id);
  store.applyTopicRows([{ id: rowId, topic: 'chat', stem: 'gamma', ntxt: 'gamma one' }]);
  v = fts.verify(store.db);
  ok('applyTopicRows 后 verify 一致', v.ok && v.indexed === v.messages, JSON.stringify(v));
  const stale = Number(
    store.db.prepare('SELECT COUNT(*) c FROM fts_bg WHERE fts_bg MATCH ?').get(fts.phrase('alpha')).c
  );
  const fresh = Number(
    store.db.prepare('SELECT COUNT(*) c FROM fts_bg WHERE fts_bg MATCH ?').get(fts.phrase('gamma')).c
  );
  ok('applyTopicRows 旧词项已删、新词项已建', stale === 1 && fresh === 1, `stale=${stale} fresh=${fresh}`);

  const bfId = Number(store.db.prepare("SELECT id FROM messages WHERE txt = 'alpha two'").get().id);
  store.db.prepare("UPDATE messages SET ntxt = '', topic = NULL, stem = NULL WHERE id = ?").run(bfId);
  const backfilled = store.backfillTopics(100);
  v = fts.verify(store.db);
  ok(
    '_backfillTopics 后 verify 一致',
    backfilled >= 1 && v.ok && v.indexed === v.messages,
    JSON.stringify({ backfilled, ...v })
  );
  const bfFresh = Number(
    store.db
      .prepare('SELECT COUNT(*) c FROM fts_bg WHERE fts_bg MATCH ?')
      .get(fts.phrase('alphatwo')).c
  );
  ok('_backfillTopics 重建的新词项可查', bfFresh === 1, `fresh=${bfFresh}`);

  store.deleteRoomData(1);
  v = fts.verify(store.db);
  const hlLeft = Number(store.db.prepare('SELECT COUNT(*) c FROM highlights WHERE rid = 1').get().c);
  const roomMsg = Number(store.db.prepare('SELECT COUNT(*) c FROM messages WHERE rid = 1').get().c);
  const roomFts = Number(
    store.db
      .prepare('SELECT COUNT(*) c FROM fts_bg WHERE rowid IN (SELECT id FROM messages WHERE rid = 1)')
      .get().c
  );
  ok(
    'deleteRoomData 后 verify 一致且 highlights 已删',
    v.ok && v.indexed === v.messages && hlLeft === 0 && roomMsg === 0 && roomFts === 0,
    JSON.stringify({ ...v, hlLeft, roomMsg, roomFts })
  );

  store.deleteVod('show1');
  v = fts.verify(store.db);
  const vodMsg = Number(store.db.prepare("SELECT COUNT(*) c FROM messages WHERE source = 'vod'").get().c);
  ok(
    'deleteVod 后 verify 一致',
    v.ok && v.indexed === v.messages && vodMsg === 0,
    JSON.stringify({ ...v, vodMsg })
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

console.log(failed ? `${failed} 项失败` : '7 项通过');
process.exitCode = failed ? 1 : 0;
