'use strict';

/**
 * 0.7.2 审计 B 批次数据层回归：
 * P0-4 VOD 指纹/导入计数/库包互导, P1-3 清理与 FTS 同事务, P1-7 CSV 公式转义,
 * P1-8 录播拉取 partial/meta 失败, P2-1 潮短语含 |, P2-2 潮写事务回滚, P2-3 取消清理潮区间。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Store } = require('../server/db');
const fts = require('../server/fts');
const csv = require('../server/csv');
const vod = require('../server/vod');
const { exportLibrary, importLibrary } = require('../server/library');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-data-'));
let passed = 0;
const ok = (name) => {
  passed++;
  console.log('  ✓ ' + name);
};
function buildFts(store) {
  fts.ensure(store.db);
  for (;;) {
    const r = fts.buildStep(store.db, { batch: 500 });
    if (r.done || !r.rows) break;
  }
}

const origFetch = global.fetch;

(async () => {
  // ---------- P1-7 CSV ----------
  {
    assert.strictEqual(csv.csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.strictEqual(csv.csvCell('+1'), "'+1");
    assert.strictEqual(csv.csvCell('-1'), "'-1");
    assert.strictEqual(csv.csvCell('@cmd'), "'@cmd");
    assert.strictEqual(csv.csvCell('\tx'), "'\tx");
    assert.strictEqual(csv.csvCell('=a,b'), '"\'=a,b"');
    assert.strictEqual(csv.csvCell('普通文本'), '普通文本');
    ok('P1-7 CSV 公式前缀中和与引号转义');
  }

  // ---------- P0-4 / P1-8 VOD ----------
  {
    const showId = 'AbCdEfGhIjKlMn';
    const storePath = path.join(dir, 'vod.db');
    const store = new Store(storePath);
    const html =
      '<title>测试录播-斗鱼视频</title>' +
      '<script>{"point_id":"999","room_id":"123","duration":"100","danmu_num":"2"}</script>';
    const list = [
      { sid: 1, uid: 'u1', nn: '甲', ctt: '同秒同话', sts: 1800000000, tl: 100 },
      { sid: 2, uid: 'u2', nn: '乙', ctt: '同秒同话', sts: 1800000000, tl: 200 },
      { sid: 3, uid: 'u3', nn: '丙', ctt: '另一句', sts: 1800000001, tl: 300 },
    ];
    let pageErrors = false;
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/show/')) return { ok: true, status: 200, text: async () => html };
      if (u.includes('getBarrageCount')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ error: 0, data: { count: 3 } }) };
      }
      if (u.includes('getBarrageListByPage')) {
        if (pageErrors && u.includes('offset=456')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ error: 7, msg: '第二页坏了' }) };
        }
        const listOut = u.includes('offset=-1') ? list : [];
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ error: 0, data: { list: listOut, pre: listOut.length ? 456 : -1 } }),
        };
      }
      throw new Error('unexpected fetch ' + u);
    };
    const r1 = await vod.importVod(store, showId);
    assert.strictEqual(r1.ok, true, JSON.stringify(r1));
    assert.strictEqual(r1.imported, 3, '同秒同话不同用户/不同 sid 不能合并');
    assert.strictEqual(r1.stored, 3);
    assert.strictEqual(r1.users, 3);
    const rows = store.db.prepare('SELECT rid, uid, cst, txt, ext, hkey FROM messages WHERE source = ?').all('vod');
    assert.strictEqual(rows.length, 3);
    const same = rows.filter((x) => x.txt === '同秒同话');
    assert.strictEqual(same.length, 2);
    assert.strictEqual(same[0].cst, same[1].cst, '两条应落在同一毫秒');
    const wantKey = (r) =>
      crypto.createHash('sha1').update(`${r.rid}|${r.ext}|${r.txt}`).digest('base64url').slice(0, 22);
    assert.strictEqual(same[0].hkey, wantKey(same[0]), 'VOD 指纹应基于 ext');
    assert.notStrictEqual(same[0].hkey, same[1].hkey);
    const r2 = await vod.importVod(store, showId, { force: true });
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    assert.strictEqual(r2.imported, 0);
    assert.strictEqual(r2.stored, 3);
    assert.strictEqual(store.getVodImport(showId).imported, 3, '重复导入后 imported 不能累加');
    ok('P0-4 VOD 指纹含 ext、导入数取实际新增、重复导入不膨胀');

    // 库包：实名与匿名互导不能翻倍（VOD 行同样）
    const anon = await exportLibrary(store, { anon: true });
    const dst = new Store(path.join(dir, 'vod-dst.db'));
    const i1 = await importLibrary(dst, anon.file);
    assert.strictEqual(i1.inserted, 3, JSON.stringify(i1));
    const full = await exportLibrary(store, { anon: false });
    const i2 = await importLibrary(dst, full.file);
    assert.strictEqual(i2.inserted, 0, JSON.stringify(i2));
    assert.strictEqual(dst.db.prepare('SELECT COUNT(*) c FROM messages WHERE source = ?').get('import').c, 3);
    ok('P0-4 库包匿名/实名互导 VOD 行不重复');

    // P1-8 中途翻页失败要标 partial，首屏失败不是成功
    pageErrors = true;
    const p1 = await vod.fetchAll(showId);
    assert.strictEqual(p1.ok, false);
    assert.strictEqual(p1.partial, true);
    assert.strictEqual(p1.pages, 1);
    assert.strictEqual(p1.rows.length, 3);
    pageErrors = false;
    global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: 5, msg: '首屏坏' }) });
    const p2 = await vod.fetchAll(showId);
    assert.strictEqual(p2.ok, false);
    assert.strictEqual(p2.partial, false);
    assert.strictEqual(p2.pages, 0);
    assert.strictEqual(p2.rows.length, 0);
    ok('P1-8 fetchAll 中途失败标 partial，首屏失败不冒充成功');

    // fetchMeta 先 503 后成功；重试耗尽抛 VOD_META
    let metaTry = 0;
    global.fetch = async () => {
      metaTry++;
      if (metaTry === 1) return { ok: false, status: 503, text: async () => 'bad' };
      return { ok: true, status: 200, text: async () => html };
    };
    const m = await vod.fetchMeta(showId, { retries: 1, timeout: 1000 });
    assert.strictEqual(m.title, '测试录播');
    assert.strictEqual(metaTry, 2);
    global.fetch = async () => ({ ok: false, status: 503, text: async () => 'bad' });
    await assert.rejects(() => vod.fetchMeta(showId, { retries: 0, timeout: 1000 }), (e) => e.code === 'VOD_META');
    ok('P1-8 fetchMeta 校验 res.ok 并重试，耗尽抛 VOD_META');

    // P2-9 fetchMeta 超时受预算约束、有限重试
    let sawSignal = null;
    global.fetch = async (_url, opts) => {
      sawSignal = opts && opts.signal;
      return new Promise((_resolve, reject) => {
        if (!opts || !opts.signal) return reject(new Error('missing timeout signal'));
        const keep = setTimeout(() => {}, 5000);
        opts.signal.addEventListener('abort', () => {
          clearTimeout(keep);
          reject(opts.signal.reason || new Error('aborted'));
        });
      });
    };
    const t0 = Date.now();
    await assert.rejects(() => vod.fetchMeta(showId, { retries: 1, timeout: 50 }), (e) => e.code === 'VOD_META');
    assert.ok(sawSignal, 'fetchMeta 应带 AbortSignal 超时');
    assert.ok(Date.now() - t0 < 2000, `超时 + 重试预算过长：${Date.now() - t0}ms`);
    ok('P2-9 fetchMeta 15s 超时信号 + 有限重试，超时预算内失败');

    // importVod meta 失败不写 vod_import
    global.fetch = async () => ({ ok: false, status: 503, text: async () => 'bad' });
    const bad = await vod.importVod(store, 'ZzYyXxWwVvUuTt');
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(store.getVodImport('ZzYyXxWwVvUuTt'), undefined);
    ok('P1-8 meta 失败时 importVod 不写导入记录');
    store.close();
    dst.close();
  }
  global.fetch = origFetch;

  // ---------- P1-3 prune / pruneRange + FTS ----------
  {
    const store = new Store(path.join(dir, 'prune-fts.db'));
    const now = Date.now();
    store.insertBatch([
      { rid: 1, uid: '1', nn: 'a', txt: '很老的内容', cst: now - 10 * 86400000, kind: 'chat' },
      { rid: 1, uid: '2', nn: 'b', txt: '很老的内容', cst: now - 9 * 86400000, kind: 'chat' },
      { rid: 1, uid: '3', nn: 'c', txt: '最近的内容', cst: now - 1000, kind: 'chat' },
    ]);
    buildFts(store);
    const removed = await store.prune(1);
    assert.strictEqual(removed, 2);
    let v = fts.verify(store.db);
    assert.ok(v.ok && v.indexed === v.messages, JSON.stringify(v));
    const oldHit = Number(store.db.prepare('SELECT COUNT(*) c FROM fts_bg WHERE fts_bg MATCH ?').get(fts.phrase('很老的')).c);
    assert.strictEqual(oldHit, 0);
    ok('P1-3 保留策略 prune 同步删 FTS');

    // pruneRange 同样同步删 FTS
    store.insertBatch([
      { rid: 1, uid: '4', nn: 'd', txt: '区间内的内容', cst: now - 2000, kind: 'chat' },
    ]);
    buildFts(store);
    const rr = await store.pruneRange({
      from: now - 5000,
      to: now - 1500,
      rid: 0,
      removeDupes: false,
      floodMode: 'none',
    });
    assert.strictEqual(rr.removed, 1);
    v = fts.verify(store.db);
    assert.ok(v.ok && v.indexed === v.messages, JSON.stringify(v));
    const hit = Number(store.db.prepare('SELECT COUNT(*) c FROM fts_bg WHERE fts_bg MATCH ?').get(fts.phrase('区间内')).c);
    assert.strictEqual(hit, 0);
    ok('P1-3 pruneRange 同步删 FTS');
    store.close();
  }

  // ---------- P2-1 潮短语含 | ----------
  {
    const store = new Store(path.join(dir, 'flood-pipe.db'));
    const base = 1800000000000;
    const rows = [];
    for (let i = 0; i < 6; i++) {
      rows.push({
        rid: 1,
        uid: 'u' + (i % 3),
        nn: 'n' + (i % 3),
        txt: '😂|😂',
        cst: base + i * 1000,
        kind: 'chat',
      });
    }
    store.insertBatch(rows);
    store.rebuildFloods({ rid: 1, since: base - 60000, minUsers: 3, minCount: 6 });
    const ev = store.db.prepare('SELECT phrase, event_start FROM flood_events WHERE rid = 1').all();
    assert.ok(ev.length >= 1);
    assert.strictEqual(ev[0].phrase, '😂|😂');
    ok('P2-1 潮短语含 | 不被拆坏');
    store.close();
  }

  // ---------- P1-3 停服 CLI 清理也同步删 FTS ----------
  {
    const cliDb = path.join(dir, 'cli-fts.db');
    const day = new Date(2026, 7, 1, 12, 0, 0, 0).getTime();
    const store = new Store(cliDb);
    store.db
      .prepare('INSERT INTO rooms (rid,name,added_at,msg_count,last_msg_at) VALUES (?,?,?,?,?)')
      .run(9101, 'CLI 测试房', day, 2, day + 1000);
    store.insertBatch([
      { rid: 9101, uid: 'u1', nn: '甲', txt: 'CLI 旧弹幕', cst: day, kind: 'chat' },
      { rid: 9101, uid: 'u2', nn: '乙', txt: 'CLI 旧弹幕', cst: day + 1000, kind: 'chat' },
    ]);
    buildFts(store);
    store.close();
    const r = spawnSync(
      process.execPath,
      [
        path.join(path.dirname(__dirname), 'tools', 'prune-range.js'),
        '--db',
        cliDb,
        '--from',
        '2026-08-01',
        '--to',
        '2026-08-01',
        '--yes',
        '--allow-live-service',
        '--json',
      ],
      { encoding: 'utf8', timeout: 30000, windowsHide: true }
    );
    assert.strictEqual(r.status, 0, `CLI 应成功：${r.stderr || r.stdout}`);
    const db = new DatabaseSync(cliDb, { readOnly: true });
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM messages').get().c, 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM fts_bg').get().c, 0);
    const v = fts.verify(db);
    assert.ok(v.ok && v.indexed === v.messages, JSON.stringify(v));
    db.close();
    ok('P1-3 停服 prune-range CLI 同步删 FTS');
  }

  // ---------- P2-2 潮写事务回滚 ----------
  {
    const store = new Store(path.join(dir, 'flood-tx.db'));
    const base = 1800000000000;
    store.db
      .prepare(
        'INSERT INTO flood_events (rid, event_start, phrase, stem, room_name, msg_count, user_count, dur_ms, topic, first_uid, first_nn, first_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(1, base, '旧事件', '旧事件', '', 6, 3, 1000, 'chat', 'u1', '甲', base, base);
    store.insertBatch([
      { rid: 1, uid: 'u1', nn: '甲', txt: '新事件', cst: base, kind: 'chat' },
      { rid: 1, uid: 'u2', nn: '乙', txt: '新事件', cst: base + 1, kind: 'chat' },
      { rid: 1, uid: 'u3', nn: '丙', txt: '新事件', cst: base + 2, kind: 'chat' },
    ]);
    store.db.exec(
      "CREATE TRIGGER fail_flood_insert BEFORE INSERT ON flood_events BEGIN SELECT RAISE(ABORT, 'boom'); END"
    );
    assert.throws(() =>
      store._applyFloodEvents({
        events: [{ rid: 1, phrase: '新事件', s: base, e: base + 1000 }],
        scanFrom: base - 10,
        rid: 1,
        minCount: 3,
      })
    );
    const left = Number(store.db.prepare('SELECT COUNT(*) c FROM flood_events WHERE rid = 1').get().c);
    assert.strictEqual(left, 1, '插入失败时旧事件必须回滚保留');
    assert.strictEqual(store.db.prepare('SELECT phrase FROM flood_events WHERE rid = 1').get().phrase, '旧事件');
    ok('P2-2 潮 DELETE+INSERT 同事务，失败回滚保留旧事件');
    store.close();
  }

  // ---------- P2-3 取消清理尾巴时潮区间 ----------
  {
    const store = new Store(path.join(dir, 'flood-cancel.db'));
    const base = 1800000000000;
    store.insertBatch([
      { rid: 1, uid: 'u1', nn: '甲', txt: '取消一', cst: base, kind: 'chat' },
      { rid: 1, uid: 'u1', nn: '甲', txt: '取消二', cst: base + 1000, kind: 'chat' },
    ]);
    const ins = store.db.prepare(
      'INSERT INTO flood_events (rid, event_start, phrase, stem, room_name, msg_count, user_count, dur_ms, topic, first_uid, first_nn, first_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    ins.run(1, base, '已删区间', '已删区间', '', 6, 3, 1000, 'chat', 'u1', '甲', base, base);
    ins.run(1, base + 5000, '未删区间', '未删区间', '', 6, 3, 1000, 'chat', 'u1', '甲', base + 5000, base + 5000);
    let calls = 0;
    const rr = await store.pruneRange({
      from: base,
      to: base + 10000,
      rid: 0,
      removeDupes: false,
      floodMode: 'tail',
      shouldStop: () => {
        calls++;
        return calls > 1;
      },
    });
    assert.strictEqual(rr.stopped, true);
    assert.strictEqual(rr.removed, 2);
    const events = store.db.prepare('SELECT phrase FROM flood_events WHERE rid = 1').all();
    assert.deepStrictEqual(events.map((e) => e.phrase), ['未删区间']);
    ok('P2-3 取消清理后只清已删区间的潮事件');
    store.close();
  }

  console.log(`test-audit-data: ${passed} 项通过`);
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    global.fetch = origFetch;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
