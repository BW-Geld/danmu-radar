'use strict';

// 停服清理 CLI 的回归：参数、停服闸、读者闸、JSON、真删。
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Store } = require('../server/db');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'tools', 'prune-range.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-prune-cli-'));
const DB = path.join(TMP, 'cli.db');
const DAY = new Date(2026, 7, 1, 12, 0, 0, 0).getTime();

function run(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: opts.timeout || 30000,
    windowsHide: true,
  });
}

function setup() {
  const store = new Store(DB);
  store.db
    .prepare('INSERT INTO rooms (rid,name,added_at,msg_count,last_msg_at) VALUES (?,?,?,?,?)')
    .run(9001, 'CLI 测试房', DAY, 20, DAY + 19 * 1000);
  const ins = store.db.prepare(
    'INSERT INTO messages (rid, uid, nn, txt, ntxt, kind, cst, hkey) VALUES (?,?,?,?,?,?,?,?)'
  );
  for (let i = 0; i < 20; i++) {
    ins.run(9001, 'u1', '甲', `cli-${i}`, `cli-${i}`, 'chat', DAY + i * 1000, `cli|${i}`);
  }
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.db.close();
}

(async () => {
  try {
    setup();

    let r = run(['--wat']);
    assert.strictEqual(r.status, 4, '未知参数应退出 4');

    r = run(['--db', DB, '--from', '2026-08-01', '--to', '2026-08-01', '--allow-live-service']);
    assert.strictEqual(r.status, 4, '缺少 --yes 应退出 4');

    r = run(['--db', DB, '--from', '2026-08-01', '--to', '2026-08-01', '--allow-live-service', '--backup']);
    assert.strictEqual(r.status, 4, '--allow-live-service 与 --backup 应互斥');

    r = run(['--db', DB, '--from', '2026-08-01', '--to', '2026-08-01', '--dry-run', '--allow-live-service', '--json']);
    assert.strictEqual(r.status, 0, `dry-run 应成功：${r.stderr || r.stdout}`);
    const j = JSON.parse(r.stdout);
    assert.strictEqual(j.dryRun, true);
    assert.strictEqual(j.preview.total, 20);
    assert.strictEqual(j.final.busy, 0);
    assert.strictEqual(j.final.checkpointed, j.final.log);

    // 另一个进程持有未提交读事务；preflight 必须 busy，退出 2。
    const reader = new DatabaseSync(DB, { readOnly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) AS n FROM messages').get();
    // 有读者时还要有新的 WAL 帧，TRUNCATE 才会返回 busy；否则 0 帧本来就能过。
    const writer = new DatabaseSync(DB);
    writer
      .prepare('INSERT INTO messages (rid, uid, nn, txt, ntxt, kind, cst, hkey) VALUES (?,?,?,?,?,?,?,?)')
      .run(9001, 'u1', '甲', 'reader-frame', 'reader-frame', 'chat', DAY + 30 * 1000, 'cli|reader');
    writer.close();
    r = run(['--db', DB, '--from', '2026-08-01', '--to', '2026-08-01', '--dry-run', '--allow-live-service']);
    assert.strictEqual(r.status, 2, `长读事务应退出 2：${r.stderr || r.stdout}`);
    reader.exec('COMMIT');
    reader.close();

    // 真删：20 条，房间归零。
    r = run(['--db', DB, '--from', '2026-08-01', '--to', '2026-08-01', '--yes', '--allow-live-service']);
    assert.strictEqual(r.status, 0, `真删应成功：${r.stderr || r.stdout}`);
    const after = new DatabaseSync(DB);
    assert.strictEqual(after.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
    assert.strictEqual(after.prepare('SELECT msg_count FROM rooms WHERE rid=9001').get().msg_count, 0);
    assert.strictEqual(after.prepare('SELECT last_msg_at FROM rooms WHERE rid=9001').get().last_msg_at, null);
    after.close();

    // 新起一个监听端口，CLI 不带 --allow-live-service 必须拒跑。
    const srv = net.createServer();
    const port = 7805;
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', resolve);
    });
    try {
      r = run(['--db', DB, '--from', '2026-08-01', '--to', '2026-08-01', '--dry-run']);
      assert.strictEqual(r.status, 2, `端口监听应退出 2：${r.stderr || r.stdout}`);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    console.log('test-prune-cli OK');
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});