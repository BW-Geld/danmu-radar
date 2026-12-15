'use strict';

/**
 * P2-10：contentless FTS5 同一 rowid 重插必须替换而不是叠加词项。
 * 走 buildStep / applyTopicRows / _backfillTopics 三条真实写入路径。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { Store } = require('../server/db');
const fts = require('../server/fts');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-fts-idempotent-'));
const dbPath = path.join(dir, 'fts-idempotent.db');
const store = new Store(dbPath);
let passed = 0;
const ok = (name, cond, extra = '') => {
  if (!cond) throw new Error(`${name} ${extra}`);
  passed++;
  console.log(`  ✓ ${name}`);
};
const hit = (term) =>
  Number(store.db.prepare('SELECT COUNT(*) c FROM fts_bg WHERE fts_bg MATCH ?').get(fts.phrase(term)).c);
const docRows = (id) =>
  id
    ? Number(store.db.prepare('SELECT COUNT(*) c FROM fts_bg_docsize WHERE id = ?').get(id).c)
    : Number(store.db.prepare('SELECT COUNT(*) c FROM fts_bg_docsize').get().c);

try {
  store.insertBatch([
    { rid: 1, uid: '1', nn: 'a', txt: 'alpha', cst: 1800000000000, kind: 'chat' },
  ]);
  fts.ensure(store.db);
  let built = 0;
  for (;;) {
    const r = fts.buildStep(store.db, { batch: 100 });
    built += r.rows;
    if (r.done || !r.rows) break;
  }
  const id = Number(store.db.prepare("SELECT id FROM messages WHERE txt = 'alpha'").get().id);
  ok('初始构建 alpha 命中、docsize=1', built === 1 && hit('alpha') === 1 && docRows(id) === 1);

  // FTS 同 rowid 重插：contentless FTS5 的 OR IGNORE 不幂等，必须用 OR REPLACE。
  // 这里直接走与 buildStep 相同的 SQL，验证 FTS5 语义；下两条再走真实业务路径。
  store.db
    .prepare('INSERT OR REPLACE INTO fts_bg(rowid, t) VALUES(?, ?)')
    .run(id, fts.bigrams('beta'));
  ok(
    '同 rowid 重插：只命中新词 beta，旧词 alpha 消失，docsize=1',
    hit('beta') === 1 && hit('alpha') === 0 && docRows(id) === 1,
    `beta=${hit('beta')} alpha=${hit('alpha')} doc=${docRows(id)}`
  );

  // applyTopicRows 路径：同一 rowid 改写两次不同的 ntxt。
  store.applyTopicRows([{ id, topic: 'chat', stem: 'gamma', ntxt: 'gamma' }]);
  store.applyTopicRows([{ id, topic: 'chat', stem: 'delta', ntxt: 'delta' }]);
  ok(
    'applyTopicRows 连续改写：只命中最新词 delta，docsize=1',
    hit('delta') === 1 && hit('gamma') === 0 && hit('beta') === 0 && docRows(id) === 1,
    `delta=${hit('delta')} gamma=${hit('gamma')} beta=${hit('beta')} doc=${docRows(id)}`
  );

  // _backfillTopics 路径：把行改回待回填，再写入另一个词。
  store.db.prepare("UPDATE messages SET txt = 'epsilon', ntxt = '', topic = NULL, stem = NULL WHERE id = ?").run(id);
  const backfilled = store.backfillTopics(100);
  ok(
    '_backfillTopics 重算覆盖旧词：只命中 epsilon，docsize=1',
    backfilled === 1 && hit('epsilon') === 1 && hit('delta') === 0 && docRows(id) === 1,
    `backfilled=${backfilled} eps=${hit('epsilon')} delta=${hit('delta')} doc=${docRows(id)}`
  );

  const v = fts.verify(store.db);
  ok('重建后 verify 一致', v.ok && v.indexed === 1 && v.messages === 1, JSON.stringify(v));

  // 删除后旧词不再命中；docsize 清空。
  store.deleteRoomData(1);
  ok(
    '删除后旧词不命中、docsize=0',
    hit('epsilon') === 0 && hit('alpha') === 0 && hit('beta') === 0 && docRows() === 0,
    `eps=${hit('epsilon')} alpha=${hit('alpha')} beta=${hit('beta')} doc=${docRows()}`
  );

  // docMax 保护仍在：索引比游标新时必须拒绝继续插。
  const db2 = path.join(dir, 'protect.db');
  const s2 = new Store(db2);
  try {
    s2.insertBatch([{ rid: 1, uid: '1', nn: 'a', txt: 'one', cst: 1800000000000, kind: 'chat' }]);
    fts.ensure(s2.db);
    fts.buildStep(s2.db, { batch: 10 });
    s2.db.prepare('UPDATE meta SET v = ? WHERE k = ?').run('0', fts.LAST_ID_KEY);
    let threw = false;
    try {
      fts.buildStep(s2.db, { batch: 10 });
    } catch (e) {
      threw = /索引超前于游标/.test(e.message);
    }
    ok('docMax 保护保留', threw);
  } finally {
    s2.close();
  }

  console.log(`test-fts-idempotent: ${passed} 项通过`);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  try { store.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}
