'use strict';

/**
 * 0.7.2 审计 B 批次 HTTP 回归：
 * P0-1 CORS/Origin/Host, P0-2 清理 token 区间校验, P0-3 畸形 URL,
 * P1-2 上传超限 413, P1-4 删房后缓存失效, P0-6 维护锁互斥, P1-9 优雅退出。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { Store } = require('../server/db');
const { exportLibrary } = require('../server/library');
const { classify } = require('../server/topics');
const { stemOf, keyOf } = require('../server/text');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-http-'));
const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-upload-'));
const dbPath = path.join(dir, 'main.db');
const uploadDbPath = path.join(uploadDir, 'upload.db');
const port = 7831;
const uploadPort = 7832;
const base = `http://127.0.0.1:${port}`;
const uploadBase = `http://127.0.0.1:${uploadPort}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function ymd(d) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function raw(portNum, text) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(portNum, '127.0.0.1', () => sock.write(text));
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (c) => (buf += c));
    sock.on('end', () => resolve(buf));
    sock.on('error', reject);
    sock.setTimeout(5000, () => {
      sock.destroy();
      reject(new Error('raw request timeout'));
    });
  });
}

async function waitPing(baseUrl) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(baseUrl + '/api/ping');
      if (r.ok) return;
    } catch {
      /* ignore */
    }
    await wait(100);
  }
  throw new Error('server did not start: ' + baseUrl);
}

function startServer(portNum, db, extraEnv = {}) {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      DANMU_PORT: String(portNum),
      DANMU_DB: db,
      DANMU_DRY: '1',
      DANMU_NO_TRAY: '1',
      DANMU_OPEN: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  return { child, getOut: () => out };
}

async function stopChild(child) {
  if (!child || child.exitCode != null) return;
  child.kill();
  await new Promise((r) => {
    const t = setTimeout(r, 1500);
    child.once('exit', () => {
      clearTimeout(t);
      r();
    });
  });
}

async function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const passed = [];
const ok = (name) => {
  passed.push(name);
  console.log('  ✓ ' + name);
};

let server;
let uploadServer;
let sseAbort = null;

(async () => {
  const store = new Store(dbPath);
  const now = Date.now();
  store.upsertRoom({ rid: 1, name: '主房', owner: '主播' });
  store.upsertRoom({ rid: 2, name: '旧房', owner: '主播' });
  store.insertBatch([
    { rid: 1, uid: 'u1', nn: '甲', txt: '缓存检验弹幕', cst: now - 3600000, kind: 'chat' },
    { rid: 1, uid: 'u2', nn: '乙', txt: '缓存检验弹幕', cst: now - 3500000, kind: 'chat' },
    { rid: 2, uid: 'u3', nn: '丙', txt: '旧弹幕看看', cst: now - 2 * 86400000, kind: 'chat' },
  ]);
  store.close();

  server = startServer(port, dbPath);
  await waitPing(base);

  // ---- P0-1 / P0-3 ----
  {
    const r = await fetch(base + '/api/ping');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('access-control-allow-origin'), null, '不得再发通配 ACAO');
    ok('P0-1 同地 GET 正常且无通配 CORS 头');

    const opt = await fetch(base + '/api/prefs', {
      method: 'OPTIONS',
      headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.strictEqual(opt.status, 204);
    assert.strictEqual(opt.headers.get('access-control-allow-origin'), null);
    ok('P0-1 跨站预检不再放行');

    const cross = await postJson(base + '/api/prefs', { prefs: {} }, { Origin: 'http://evil.example' });
    assert.strictEqual(cross.status, 403);
    ok('P0-1 跨站 Origin 状态变更 403');

    const badOrigin = await postJson(base + '/api/prefs', { prefs: {} }, { Origin: 'http://127.0.0.1:1' });
    assert.strictEqual(badOrigin.status, 403);
    ok('P0-1 异端口 Origin 视为跨站');

    const plain = await fetch(base + '/api/prefs', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ prefs: {} }),
    });
    assert.strictEqual(plain.status, 415);
    ok('P0-1 无 Origin + text/plain 状态变更 415');

    const noOrigin = await postJson(base + '/api/prefs', { prefs: {} });
    assert.strictEqual(noOrigin.status, 200);
    ok('P0-1 无 Origin + JSON（curl/测试）保留');

    const sameOrigin = await postJson(base + '/api/prefs', { prefs: {} }, { Origin: base });
    assert.strictEqual(sameOrigin.status, 200);
    ok('P0-1 同源 Origin 放行');

    const badHost = await raw(port, 'GET /api/ping HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n');
    assert.match(badHost, /^HTTP\/1\.1 403/);
    ok('P0-1 非允许 Host 403');

    const malformed = await raw(port, 'GET /api/ping HTTP/1.1\r\nHost: [::1\r\nConnection: close\r\n\r\n');
    assert.match(malformed, /^HTTP\/1\.1 400/);
    ok('P0-3 畸形 URL 返回 400 不崩');

    const garbage = await raw(port, 'THIS IS NOT HTTP\r\n\r\n');
    assert.match(garbage, /^HTTP\/1\.1 400/);
    const still = await fetch(base + '/api/ping');
    assert.strictEqual(still.status, 200);
    ok('P0-3 clientError 400 且服务继续可用');
  }

  // ---- P0-2 ----
  {
    const old = new Date(now - 2 * 86400000);
    const day = ymd(old);
    const pv = await fetch(`${base}/api/prune/preview?from=${day}&to=${day}&rid=0`).then((r) => r.json());
    assert.strictEqual(pv.ok, true, JSON.stringify(pv));
    assert.ok(pv.total >= 1, 'old room should have rows');
    const bad1 = await postJson(base + '/api/prune/range', {
      token: pv.token,
      from: day,
      to: day,
      rid: 1,
      removeDupes: false,
      backup: false,
      floodMode: 'none',
    });
    assert.strictEqual(bad1.status, 409);
    const bad2 = await postJson(base + '/api/prune/range', {
      token: pv.token,
      from: '2000-01-01',
      to: day,
      rid: 0,
      removeDupes: false,
      backup: false,
      floodMode: 'none',
    });
    assert.strictEqual(bad2.status, 409);
    ok('P0-2 提交区间与预览不一致返回 409');
    const good = await postJson(base + '/api/prune/range', {
      token: pv.token,
      from: day,
      to: day,
      rid: 0,
      removeDupes: false,
      backup: false,
      floodMode: 'none',
    });
    assert.strictEqual(good.status, 200, JSON.stringify(await good.clone().text()));
    const gb = await good.json();
    assert.ok(gb.removed >= 1, '应删掉旧房弹幕');
    ok('P0-2 区间一致时清理成功');
  }

  // ---- P1-4 ----
  {
    const s1 = await fetch(`${base}/api/search?q=${encodeURIComponent('缓存检验弹幕')}`).then((r) => r.json());
    assert.ok((s1.total || 0) >= 2, JSON.stringify(s1));
    const del = await fetch(`${base}/api/rooms/1?forget=1`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
    });
    assert.strictEqual(del.status, 200);
    const db = await del.json();
    assert.ok(!(db.rooms || []).some((r) => Number(r.rid) === 1), '删房后列表不能还有 rid=1');
    const s2 = await fetch(`${base}/api/search?q=${encodeURIComponent('缓存检验弹幕')}`).then((r) => r.json());
    assert.strictEqual(s2.total || 0, 0, '删房后检索缓存必须失效');
    const rooms = await fetch(base + '/api/rooms').then((r) => r.json());
    assert.ok(!(rooms.rooms || []).some((r) => Number(r.rid) === 1));
    ok('P1-4 删房后房间列表与搜索缓存即时失效');
  }

  // ---- P0-6 ----
  {
    const a = postJson(base + '/api/admin/backfill', {});
    const b = postJson(base + '/api/admin/backfill', {});
    const [ra, rb] = await Promise.all([a, b]);
    const codes = [ra.status, rb.status].sort((x, y) => x - y);
    assert.deepStrictEqual(codes, [200, 409], '并发回填应一个成功一个 409');
    const ran = ra.status === 200 ? await ra.json() : await rb.json();
    assert.strictEqual(ran.ok, true);
    ok('P0-6 并发 /admin/backfill 维护锁互斥');

    const fa = postJson(base + '/api/admin/floods', { since: Date.now() - 3600000 });
    const fb = postJson(base + '/api/admin/floods', { since: Date.now() - 3600000 });
    const [rfa, rfb] = await Promise.all([fa, fb]);
    const fcodes = [rfa.status, rfb.status].sort((x, y) => x - y);
    assert.deepStrictEqual(fcodes, [200, 409], '并发弹幕潮重建应一个成功一个 409');
    const full = await postJson(base + '/api/admin/floods', { since: 0 });
    assert.strictEqual(full.status, 400, 'since=0 未传 full=1 应拒绝');
    ok('P0-6 并发 /admin/floods 维护锁互斥且全量需显式确认');
  }

  // ---- P1-2 上传超限 ----
  // ---- P0-6 库包导入后台重算弹幕潮 + 持锁 ----
  {
    const libSrc = new Store(path.join(dir, 'library-src.db'));
    libSrc.upsertRoom({ rid: 9, name: '库包房', owner: '主播' });
    const rows = [];
    const baseMs = Date.now() - 3600000;
    for (let i = 0; i < 12; i++) {
      rows.push({
        rid: 9,
        uid: 'lu' + (i % 3),
        nn: '库友',
        txt: '库包弹幕' + i,
        cst: baseMs + i * 1000,
        kind: 'chat',
      });
    }
    libSrc.insertBatch(rows);
    const pkg = await exportLibrary(libSrc, { anon: true });
    libSrc.close();
    const body = fs.readFileSync(pkg.file);
    const imp = await fetch(base + '/api/library/import', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', Origin: base },
      body,
    });
    assert.strictEqual(imp.status, 200, '库包导入应成功');
    const ij = await imp.json();
    assert.strictEqual(ij.ok, true, JSON.stringify(ij));
    assert.strictEqual(ij.floodPending, true, '导入应先返回，弹幕潮后台重算');
    const during = await postJson(base + '/api/admin/floods', { since: Date.now() - 3600000 });
    assert.strictEqual(during.status, 409, '后台重算期间维护锁必须仍被持有');
    const pv = await fetch(base + '/api/vod/preview?input=AbCdEfGhIjKlMn');
    assert.strictEqual(pv.status, 409, 'P2-9 维护锁内预览应 409');
    const vi = await fetch(base + '/api/import/vod', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: base },
      body: JSON.stringify({ input: 'AbCdEfGhIjKlMn' }),
    });
    assert.strictEqual(vi.status, 409, 'P2-9 维护锁内录播导入应 409');
    let released = false;
    for (let i = 0; i < 40; i++) {
      await wait(100);
      const r = await postJson(base + '/api/admin/floods', { since: Date.now() - 10 * 60000 });
      if (r.status === 200) {
        released = true;
        break;
      }
      assert.strictEqual(r.status, 409, '释放前应一直是 409');
    }
    assert.strictEqual(released, true, '后台重算结束后必须释放维护锁');
    ok('P0-6 库包导入弹幕潮后台 worker，完成前持锁、完成后释放；P2-9 预览/导入维护锁互斥 409');
    assert.strictEqual(ij.topicsPending, true, '词条分类应随库包导入后台重算');
    const checked = new Store(dbPath, { readOnly: true });
    try {
      const row = checked.db.prepare("SELECT txt, topic, stem, ntxt FROM messages WHERE rid = 9 LIMIT 1").get();
      assert.ok(row, '库包行应已入库');
      assert.strictEqual(row.topic, classify(row.txt));
      assert.strictEqual(row.stem, stemOf(row.txt));
      assert.strictEqual(row.ntxt, keyOf(row.txt));
    } finally {
      checked.close();
    }
    ok('P2-4 库包导入后台 worker 用当前 classify 重算 topic/stem/ntxt');
  }

  {
    uploadServer = startServer(uploadPort, uploadDbPath, { DANMU_UPLOAD_LIMIT: '64' });
    await waitPing(uploadBase);
    const r = await fetch(uploadBase + '/api/library/import', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', Origin: uploadBase },
      body: Buffer.alloc(200, 7),
    });
    assert.strictEqual(r.status, 413, '超限应返回 413 而不是断连接');
    const j = await r.json();
    assert.strictEqual(j.ok, false);
    const ping = await fetch(uploadBase + '/api/ping');
    assert.strictEqual(ping.status, 200);
    ok('P1-2 上传超限 413 且服务不崩');

    // P2-8 请求体错误：畸形 JSON 400、超限 413，带 Connection: close
    const badJson = await raw(
      port,
      `POST /api/prefs HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${base}\r\nContent-Type: application/json\r\nContent-Length: 4\r\nConnection: close\r\n\r\n{bad`
    );
    assert.match(badJson, /^HTTP\/1\.1 400/);
    assert.match(badJson, /connection:\s*close/i);
    ok('P2-8 畸形 JSON 返回 400 + Connection: close');
    const bigBody = 'x'.repeat((1 << 20) + 10);
    const bigReq = await raw(
      port,
      `POST /api/prefs HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${base}\r\nContent-Type: application/json\r\nContent-Length: ${bigBody.length}\r\nConnection: close\r\n\r\n${bigBody}`
    );
    assert.match(bigReq, /^HTTP\/1\.1 413/);
    assert.match(bigReq, /connection:\s*close/i);
    ok('P2-8 请求体超 1MB 返回 413 + Connection: close');
  }

  // ---- P1-9 优雅退出 + SSE ----
  {
    sseAbort = new AbortController();
    const sse = await fetch(base + '/api/stream', { signal: sseAbort.signal });
    assert.strictEqual(sse.status, 200);
    const reader = sse.body.getReader();
    const first = await reader.read();
    assert.ok(first.value && first.value.length > 0, 'SSE 应有首条数据');
    const t0 = Date.now();
    const exitP = new Promise((resolve) => server.child.once('exit', (code) => resolve({ code, ms: Date.now() - t0 })));
    const sd = await postJson(base + '/api/shutdown', { confirm: true });
    assert.strictEqual(sd.status, 200);
    const ex = await Promise.race([exitP, wait(6000).then(() => ({ code: 'timeout', ms: 6000 }))]);
    assert.notStrictEqual(ex.code, 'timeout', '优雅退出应在 5 秒内完成');
    assert.ok(ex.ms < 5200, `退出耗时 ${ex.ms}ms`);
    sseAbort.abort();
    ok('P1-9 连接 SSE 时 /api/shutdown 可优雅退出');
  }

  console.log(`test-audit-http: ${passed.length} 项通过`);
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      sseAbort?.abort();
    } catch {}
    await stopChild(server?.child);
    await stopChild(uploadServer?.child);
    await wait(100);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(uploadDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
