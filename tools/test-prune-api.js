'use strict';

// 按日期清理的 HTTP 回归：含今天封顶、预览后新增导致 409、重新预览后能删。
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Store } = require('../server/db');

const root = path.join(__dirname, '..');
const dbPath = path.join(os.tmpdir(), `danmu-prune-api-${process.pid}.db`);
const port = 7796;
const base = `http://127.0.0.1:${port}`;

function ymd(d) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
async function waitPing() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) return;
    } catch {
      /* ignore */
    }
    await wait(200);
  }
  throw new Error('server did not start');
}
async function call(pathname, opts) {
  const r = await fetch(base + pathname, opts);
  const body = await r.json();
  return { status: r.status, body };
}

let server;
(async () => {
  const store = new Store(dbPath);
  const now = Date.now();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const elapsed = Math.max(1, now - dayStart.getTime());
  const seed = (frac) => dayStart.getTime() + Math.floor(elapsed * frac);
  const ins = store.db.prepare(
    'INSERT INTO messages (rid, uid, nn, txt, ntxt, kind, cst, hkey) VALUES (?,?,?,?,?,?,?,?)'
  );
  ins.run(1, 'u1', '甲', '一', '一', 'chat', seed(0.2), 'a1');
  ins.run(1, 'u1', '甲', '二', '二', 'chat', seed(0.5), 'a2');
  ins.run(1, 'u2', '乙', '三', '三', 'chat', seed(0.8), 'a3');
  store.close();

  server = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      DANMU_PORT: String(port),
      DANMU_DB: dbPath,
      DANMU_DRY: '1',
      DANMU_NO_TRAY: '1',
    },
    stdio: 'ignore',
  });
  await waitPing();

  const today = ymd(new Date());
  const first = await call(`/api/prune/preview?from=${today}&to=${today}&rid=0`);
  assert.strictEqual(first.status, 200, JSON.stringify(first.body));
  assert.strictEqual(first.body.toCapped, true, '含今天应封顶到当前');
  assert.strictEqual(first.body.total, 3);

  // 预览之后补一条落在区间内的消息：token 应失效（409）
  const s2 = new Store(dbPath);
  s2.db
    .prepare('INSERT INTO messages (rid, uid, nn, txt, ntxt, kind, cst, hkey) VALUES (?,?,?,?,?,?,?,?)')
    .run(1, 'u3', '丙', '四', '四', 'chat', seed(0.9), 'a4');
  s2.close();
  const conflict = await call('/api/prune/range', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: first.body.token, rid: 0, removeDupes: false, backup: false }),
  });
  assert.strictEqual(conflict.status, 409, JSON.stringify(conflict.body));

  const second = await call(`/api/prune/preview?from=${today}&to=${today}&rid=0`);
  assert.strictEqual(second.body.total, 4);

  // 再次预览后补一条「现在」的消息：to 已封顶，不应让 token 再失效
  const s3 = new Store(dbPath);
  s3.db
    .prepare('INSERT INTO messages (rid, uid, nn, txt, ntxt, kind, cst, hkey) VALUES (?,?,?,?,?,?,?,?)')
    .run(1, 'u4', '丁', '五', '五', 'chat', Date.now(), 'a5');
  s3.close();
  const done = await call('/api/prune/range', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: second.body.token, rid: 0, removeDupes: false, backup: false }),
  });
  assert.strictEqual(done.status, 200, JSON.stringify(done.body));
  assert.strictEqual(done.body.removed, 4, '封顶前 4 条应删除');
  const left = new Store(dbPath);
  assert.strictEqual(left.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 1, '封顶后新消息应保留');
  left.close();
  console.log('test-prune-api OK');
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (server) {
      server.kill();
      await wait(300);
    }
    for (const f of [dbPath, dbPath + '-wal', dbPath + '-shm']) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
  });
