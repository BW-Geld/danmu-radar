'use strict';

/**
 * 检索 worker 自测：
 *   1) worker 结果与进程内 analysis.search 完全一致（counts / total / 首屏 id / 分组）
 *   2) 缓存命中 + invalidate 后立刻看到新数据
 *   3) 超时 → timeout 错误、worker 重建、后续请求正常
 *   4) 队列上限 → busy，不挂死
 *   5) stop() 后进程能正常退出
 *
 *   node tools/test-search-worker.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/db');
const analysis = require('../server/analysis');
const service = require('../server/search-service');

process.env.DANMU_SEARCH_TEST = '1';

const DB = path.join(os.tmpdir(), `danmu-search-worker-${process.pid}.db`);
for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);

const store = new Store(DB);
const RID = 930001;
const RID2 = 930002;
const base = Date.now() - 3600 * 1000;

store.upsertRoom({ rid: RID, name: '合成房一', owner: 't', owner_uid: '1', status: 'live' });
store.upsertRoom({ rid: RID2, name: '合成房二', owner: 't', owner_uid: '1', status: 'live' });

let n = 0;
function put(txt, rid = RID, uid = 1, dt = 0) {
  n += 1;
  store.insertBatch([
    {
      rid,
      roomName: rid === RID ? '合成房一' : '合成房二',
      uid: String(uid),
      nn: `观众${uid}`,
      txt,
      cst: base + dt + n * 10,
      level: 10,
      kind: 'chat',
    },
  ]);
  return base + dt + n * 10;
}

const t1 = put('哈哈', RID, 1, 0);
put('哈哈', RID, 2, 100);
put('哈哈', RID, 3, 200);
put('哈哈', RID2, 4, 300);
put('笑死', RID, 5, 400);
put('笑死', RID2, 6, 500);
put('无关内容', RID, 7, 600);

const logs = [];
const log = (m) => logs.push(String(m));

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function signature(r) {
  return JSON.stringify({
    counts: r.counts,
    total: r.total,
    ids: (r.rows || []).slice(0, 20).map((x) => x.id),
    groups: (r.groups || []).map((g) => [g.g, g.n]),
  });
}

function sameAsInProcess(name, opts) {
  analysis.clearCaches();
  const expected = analysis.search(store, { ...opts });
  return service.search({ ...opts }).then((got) => {
    if (!got.ok) {
      check(name, false, `worker 返回 ${got.code}: ${got.error}`);
      return;
    }
    const a = signature(expected);
    const b = signature(got.result);
    check(name, a === b, a === b ? '' : `\n    期望 ${a}\n    实际 ${b}`);
  });
}

async function main() {
  service.init({ dbPath: DB, log, test: true, timeoutMs: 5000, queueLimit: 3, queueWaitMs: 3000 });
  const ready = await service.whenReady();
  check('worker 就绪', ready === true);

  await sameAsInProcess('一致：芜湖（无结果）', { q: '芜湖', limit: 20 });
  await sameAsInProcess('一致：哈哈（全部房间）', { q: '哈哈', limit: 20, synonym: true, cooccur: true });
  await sameAsInProcess('一致：哈哈 + rid', { q: '哈哈', rid: RID, limit: 20, synonym: true, cooccur: true });
  await sameAsInProcess('一致：哈哈 + 时间范围', {
    q: '哈哈',
    from: t1 - 1,
    to: t1 + 1000,
    limit: 20,
    synonym: true,
    cooccur: true,
  });

  // ---------------------------------------------------------------- 缓存
  // 用没在前面的「一致性」用例里搜过的词，避免缓存已经被预热。
  const c1 = await service.search({ q: '笑死', limit: 20 });
  const c2 = await service.search({ q: '笑死', limit: 20 });
  check('缓存：第一次未命中', c1.ok && c1.result.cached !== true, c1.ok ? String(c1.result.cached) : c1.code);
  check('缓存：第二次 cached=true', c2.ok && c2.result.cached === true, c2.ok ? String(c2.result.cached) : c2.code);
  const before = c2.ok ? c2.result.total : -1;

  put('笑死 新增一条', RID, 8, 700);
  service.invalidate();
  const c3 = await service.search({ q: '笑死', limit: 20 });
  check('失效后重算未命中', c3.ok && c3.result.cached !== true, c3.ok ? String(c3.result.cached) : c3.code);
  check('失效后能看到新数据', c3.ok && c3.result.total === before + 1, `${before} → ${c3.ok ? c3.result.total : '?'}`);

  // ---------------------------------------------------------------- 导出
  const expSearch = await service.exportCsv({ kind: 'search', q: '哈哈', synonym: true });
  check(
    '导出：检索 CSV 行数与表头正确',
    expSearch.ok &&
      expSearch.result.count === 7 &&
      expSearch.result.csv.startsWith('\uFEFF时间,房间,UID,昵称,等级,粉丝牌,来源,命中,内容'),
    expSearch.ok ? `count=${expSearch.result.count}` : expSearch.code
  );
  const expUser = await service.exportCsv({ kind: 'user', uid: '1' });
  check(
    '导出：用户 CSV 行数正确',
    expUser.ok && expUser.result.count === 1,
    expUser.ok ? `count=${expUser.result.count}` : expUser.code
  );
  const expNone = await service.exportCsv({ kind: 'user', uid: '999999' });
  check('导出：无数据返回 count=0', expNone.ok && expNone.result.count === 0, expNone.ok ? 'count=0' : expNone.code);

  // ---------------------------------------------------------------- 超时
  service.stop();
  // 环境敏感参数：300ms 连 worker 重建都不够，不是产品行为。
  service.init({ dbPath: DB, log, test: true, timeoutMs: 1500, firstTimeoutMs: 1500, queueLimit: 3, queueWaitMs: 2000 });
  await service.whenReady();
  const slow = await service.search({ q: '哈哈', limit: 20, stallMs: 2000 });
  check('超时返回 timeout', slow.ok === false && slow.code === 'timeout', JSON.stringify(slow));
  const readyAgain = await service.whenReady();
  check('超时后 worker 重建', readyAgain === true);
  const after = await service.search({ q: '哈哈', limit: 20 });
  check('重建后查询正常', after.ok === true && after.result.total > 0, after.ok ? String(after.result.total) : after.code);
  const busyErr = await service.search({ q: '哈哈', limit: 20, simulateBusy: true });
  check('SQLITE_BUSY 映射为 busy', busyErr.ok === false && busyErr.code === 'busy', busyErr.code || 'ok');

  // ---------------------------------------------------------------- 队列
  service.stop();
  service.init({ dbPath: DB, log, test: true, timeoutMs: 5000, queueLimit: 3, queueWaitMs: 3000 });
  await service.whenReady();
  const burst = await Promise.all(
    Array.from({ length: 5 }, () => service.search({ q: '哈哈', limit: 20, stallMs: 300 }))
  );
  const okCount = burst.filter((r) => r.ok).length;
  const busy = burst.filter((r) => !r.ok && r.code === 'busy').length;
  check('队列上限：5 并发里恰好 1 个 busy', okCount === 4 && busy === 1, `ok=${okCount} busy=${busy}`);

  service.stop();
  check('stop 后状态为 stopped', service.getState().state === 'stopped');
  check('日志里有就绪记录', logs.some((m) => m.includes('worker 就绪')));

  // ---------------------------------------------------------------- P2-7 worker 崩溃后按退避重试
  {
    service.stop();
    const beforeLogs = logs.length;
    // 用目录当数据库文件，worker 启动即 fatal + exit
    service.init({ dbPath: os.tmpdir(), log, test: true });
    await new Promise((r) => setTimeout(r, 250));
    const st = service.getState();
    const since = logs.slice(beforeLogs).filter((m) => m.includes('worker 不可用')).length;
    check(
      'P2-7 worker 崩溃进入 unavailable，不在 exit 时立即重建绕过退避',
      st.state === 'unavailable' && since === 1 && st.retryFails >= 1,
      JSON.stringify({ state: st.state, since, retryFails: st.retryFails })
    );
    service.stop();
  }

  service.stop();
  store.close();
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);

  console.log(`\n${pass} 通过，${fail} 失败`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
