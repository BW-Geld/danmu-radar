'use strict';

/** P1-1 硬超时只终结所属 worker，并让新 worker 继续服务。 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.DANMU_SEARCH_TEST = '1';
process.env.DANMU_SEARCH_HARD_KILL_MS = '150';
const { Store } = require('../server/db');
const ss = require('../server/search-service');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-search-hard-'));
const dbPath = path.join(dir, 's.db');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const store = new Store(dbPath);
  store.insertBatch([
    { rid: 1, uid: 'u1', nn: '甲', txt: '硬超时测试', cst: 1800000000000, kind: 'chat' },
  ]);
  store.close();

  ss.init({ dbPath, timeoutMs: 50, firstTimeoutMs: 50, queueWaitMs: 2000, test: true, log: () => {} });
  assert.strictEqual(await ss.whenReady(), true);
  const a = await ss.search({ q: '硬超时', stallMs: 800 });
  assert.strictEqual(a.ok, false);
  assert.strictEqual(a.code, 'timeout');
  // 等硬超时（150ms）杀旧 worker 并补建新 worker
  await sleep(350);
  const t0 = Date.now();
  const b = await ss.search({ q: '硬超时' });
  const ms = Date.now() - t0;
  assert.strictEqual(b.ok, true, JSON.stringify(b));
  assert.ok(b.result && b.result.total >= 1, '新 worker 应能查到数据');
  assert.ok(ms < 600, `新 worker 应迅速服务，实际 ${ms}ms`);
  console.log('test-audit-search-hard: P1-1 硬超时杀旧 worker 后新 worker 可用 通过');
  ss.stop();
  await sleep(200);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  // 旧 worker 里的同步 sleep 可能还没结束，测试直接退出
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
  try {
    ss.stop();
  } catch {}
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
});
