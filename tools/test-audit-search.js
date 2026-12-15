'use strict';

/** P1-1 检索 worker 软超时后不往忙 worker 派新请求。 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.DANMU_SEARCH_TEST = '1';
process.env.DANMU_SEARCH_HARD_KILL_MS = '5000';
const { Store } = require('../server/db');
const ss = require('../server/search-service');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'danmu-audit-search-'));
const dbPath = path.join(dir, 's.db');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const store = new Store(dbPath);
  store.insertBatch([
    { rid: 1, uid: 'u1', nn: '甲', txt: '测试消息 hello', cst: 1800000000000, kind: 'chat' },
    { rid: 1, uid: 'u2', nn: '乙', txt: '测试消息 world', cst: 1800000001000, kind: 'chat' },
  ]);
  store.close();

  ss.init({
    dbPath,
    timeoutMs: 100,
    firstTimeoutMs: 100,
    queueWaitMs: 2000,
    coldMs: 0,
    test: true,
    log: () => {},
  });
  assert.strictEqual(await ss.whenReady(), true, 'worker 应就绪');
  const warm = await ss.search({ q: '测试' });
  assert.strictEqual(warm.ok, true, JSON.stringify(warm));

  const pA = ss.search({ q: '测试', stallMs: 400 });
  const pB = ss.search({ q: '测试', stallMs: 10 });
  let bDone = false;
  let bResult = null;
  pB.then((r) => {
    bDone = true;
    bResult = r;
  });
  await sleep(250);
  const st = ss.getState();
  assert.strictEqual(bDone, false, '软超时后排队请求不能被派给仍忙的 worker');
  assert.strictEqual(st.inflight, null);
  assert.strictEqual(st.queued, 1);
  assert.strictEqual(st.abandoned, 1);
  assert.strictEqual(st.dying, 0, '软超时不应杀掉 worker');

  const a = await pA;
  assert.strictEqual(a.ok, false);
  assert.strictEqual(a.code, 'timeout');
  await sleep(80);
  assert.strictEqual(bDone, false, '旧请求跑完前仍不能派发');
  const b = await pB;
  assert.strictEqual(bDone, true);
  assert.ok(bResult && b.result, '第二请求应正常返回');
  assert.strictEqual(b.ok, true, JSON.stringify(b));
  const after = ss.getState();
  assert.strictEqual(after.abandoned, 0);
  assert.strictEqual(after.queued, 0);
  assert.strictEqual(after.dying, 0);
  console.log('test-audit-search: P1-1 软超时阻塞派发/worker 保留 通过');
  ss.stop();
  await sleep(50);
  fs.rmSync(dir, { recursive: true, force: true });
})().catch(async (err) => {
  console.error(err);
  process.exitCode = 1;
  try {
    ss.stop();
  } catch {}
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
});
