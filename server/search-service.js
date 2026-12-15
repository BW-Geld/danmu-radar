'use strict';

/**
 * 检索服务：主线程只做转发，检索流水线跑在 worker 里。
 *
 * 设计取舍：
 * - 只搬 SQL 不够：强相关挖掘是纯 JS，实测 +2.7–3.5 秒，仍在主线程上；所以整条流水线搬走。
 * - 不做主线程回退：回退等于把几秒阻塞原样搬回来，而且主线程上的同步查询无法中断。
 *   不可用时直接返回 503，让前端提示重试。
 * - 超时只判「已派发」的请求：排队中的请求还没执行，重建后重派即可，不能一起判死。
 * - 超时从派发开始计时；排队另有自己的等待上限，避免队尾请求「还没跑就超时」。
 * - 只读连接、短事务：worker 不持有跨请求事务，避免挡住 WAL checkpoint。
 *
 * 关于「超时」的准确含义（不要写成硬超时）：
 * `worker.terminate()` 停不掉正在执行的同步原生 SQLite 调用——线程要等原生调用返回才能退出。
 * 所以超时只是「主线程不再等」：把该 worker 转入 dying 集合，立刻起一个新的继续服务；
 * 旧线程会在查询自然结束后退出，退出时记录存活时长。dying 达到上限后不再新建，
 * 直接返回忙，避免连续超时叠出多个僵尸读事务挡住 checkpoint。
 */

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const analysis = require('./analysis');

const WORKER_FILE = path.join(__dirname, 'search-worker.js');
const WARM_FILE = path.join(__dirname, 'warm-worker.js');

function envNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const DEFAULTS = {
  timeoutMs: envNum('DANMU_SEARCH_TIMEOUT_MS', 30000),
  // 冷启动首查预算：第一次成功检索之前放宽，避免机器 I/O 争用把首查直接打成 503。
  // 冷盘上首次全表扫实测 206s；首查窗口给到 240s，成功一次后回到 30s。
  firstTimeoutMs: envNum('DANMU_SEARCH_FIRST_TIMEOUT_MS', 240000),
  // 120s 太晚：重启后的首搜会整段落在冷盘上（实测 55.9s）。rooms 全表扫已删除，30s 起预热代价可控。
  warmDelayMs: envNum('DANMU_SEARCH_WARM_DELAY_MS', 30000),
  warmChunk: envNum('DANMU_SEARCH_WARM_CHUNK', 20000),
  warmGapMs: envNum('DANMU_SEARCH_WARM_GAP_MS', 50),
  exportTimeoutMs: envNum('DANMU_EXPORT_TIMEOUT_MS', 120000),
  queueLimit: envNum('DANMU_SEARCH_QUEUE', 3),
  queueWaitMs: envNum('DANMU_SEARCH_QUEUE_WAIT_MS', 10000),
  // 软超时只让本次请求失败，worker 继续跑；只有超过这个时长才终结 worker。
  hardKillMs: envNum('DANMU_SEARCH_HARD_KILL_MS', 90000),
  maxDying: 2,
  retryFirstMs: 1000,
  retryMaxMs: 30000,
  slowAfterFails: 5,
  retrySlowMs: 60000,
};

let cfg = { ...DEFAULTS };
let log = (m) => console.warn(m);
let state = 'idle'; // idle | starting | ready | unavailable | stopped
let worker = null;
let seq = 0;
let inflight = null;
let queue = [];
let retryTimer = null;
let retryDelay = DEFAULTS.retryFirstMs;
let retryFails = 0;
let readyWaiters = [];
let lastReadyAt = 0;
let firstSearchDone = false;
/** 超时/失败后没有真正停下的旧 worker：worker -> { at } */
const dying = new Map();

// ---- ntxt 预热（后台，检索优先） ----
let warmTimer = null;
let warmWorker = null;
let warmCursor = 0;
let warmStartAt = 0;
let warmDone = false;
let warmState = 'idle'; // idle | pending | running | done
/** 进程启动后的冷窗口：OS 页缓存是空的，换一个词就是一次新的冷读，预算必须按首查给。 */
let coldUntil = 0;
/** 软超时后仍在 worker 里执行的请求：id -> entry（保留 hardKill 计时） */
const abandoned = new Map();

function getState() {
  return {
    state,
    ready: state === 'ready',
    inflight: inflight
      ? { id: inflight.id, kind: inflight.kind, q: (inflight.payload && inflight.payload.q) || '' }
      : null,
    queued: queue.length,
    dying: dying.size,
    warmState,
    abandoned: abandoned.size,
    firstSearchDone,
    retryFails,
    lastReadyAt,
  };
}

function err(code, message) {
  return { ok: false, code, error: message };
}

function warmSchedule(ms) {
  if (warmTimer) clearTimeout(warmTimer);
  warmTimer = setTimeout(warmTick, Math.max(0, ms));
  if (warmTimer.unref) warmTimer.unref();
}

function startWarm() {
  if (state === 'stopped' || warmDone || warmTimer || warmWorker) return;
  try {
    // 刚开机时页缓存是空的，meta 里的时间戳不可信：强制预热。
    const freshBoot = os.uptime() * 1000 < 30 * 60 * 1000;
    const at = freshBoot ? 0 : Number(cfg.store && cfg.store.metaGet('search_warm_at'));
    if (at && Date.now() - at < 30 * 60 * 1000) {
      warmDone = true;
      warmState = 'done';
      log('[检索] ntxt 预热跳过（30 分钟内已预热）');
      return;
    }
  } catch {
    /* ignore */
  }
  warmStartAt = Date.now();
  warmState = 'pending';
  log(`[检索] ntxt 预热将在 ${Math.round(cfg.warmDelayMs / 1000)}s 后开始（后台，可被检索打断）`);
  warmSchedule(cfg.warmDelayMs);
}

function warmTick() {
  warmTimer = null;
  if (state === 'stopped' || warmDone) return;
  if (inflight || queue.length) {
    warmSchedule(1000);
    return;
  }
  warmState = 'running';
  const w = new Worker(WARM_FILE, {
    workerData: { dbPath: cfg.dbPath, fromId: warmCursor, limit: cfg.warmChunk },
  });
  warmWorker = w;
  let settled = false;
  w.once('message', (msg) => {
    if (settled) return;
    settled = true;
    warmWorker = null;
    try {
      w.terminate();
    } catch {
      /* ignore */
    }
    if (!msg || !msg.ok) {
      log(`[检索] ntxt 预热失败：${(msg && msg.error) || 'unknown'}`);
      warmSchedule(60000);
      return;
    }
    warmCursor = msg.lastId || warmCursor;
    if (msg.n < cfg.warmChunk) {
      warmDone = true;
      warmState = 'done';
      log(`[检索] ntxt 预热完成 ${Date.now() - warmStartAt}ms（到 id=${warmCursor}）`);
      try {
        if (cfg.store) cfg.store.metaSet('search_warm_at', String(Date.now()));
      } catch {
        /* ignore */
      }
      return;
    }
    warmSchedule(cfg.warmGapMs);
  });
  w.once('error', (err) => {
    if (settled) return;
    settled = true;
    warmWorker = null;
    log(`[检索] ntxt 预热错误：${err.message}`);
    warmSchedule(60000);
  });
  w.once('exit', (code) => {
    if (settled) return;
    settled = true;
    warmWorker = null;
    log(`[检索] ntxt 预热 worker 提前退出 code=${code}`);
    warmSchedule(60000);
  });
}

function whenReady() {
  if (state === 'ready') return Promise.resolve(true);
  if (state === 'stopped' || state === 'unavailable') return Promise.resolve(false);
  return new Promise((resolve) => readyWaiters.push(resolve));
}

function setReady() {
  state = 'ready';
  lastReadyAt = Date.now();
  retryFails = 0;
  retryDelay = cfg.retryFirstMs;
  const waiters = readyWaiters;
  readyWaiters = [];
  for (const w of waiters) w(true);
  drain();
}

function clearQueueTimers(entry) {
  if (entry && entry.waitTimer) {
    clearTimeout(entry.waitTimer);
    entry.waitTimer = null;
  }
}

function dropFromQueue(entry) {
  const i = queue.indexOf(entry);
  if (i >= 0) queue.splice(i, 1);
}

function finish(entry, result) {
  if (!entry) return;
  if (entry.timeoutTimer) {
    clearTimeout(entry.timeoutTimer);
    entry.timeoutTimer = null;
  }
  clearQueueTimers(entry);
  entry.resolve(result);
}

function clearAbandoned() {
  for (const e of abandoned.values()) {
    if (e.hardTimer) clearTimeout(e.hardTimer);
  }
  abandoned.clear();
}

function rejectQueue(code, message) {
  for (const entry of queue.splice(0)) finish(entry, err(code, message));
}

function walInfo() {
  let wal = -1;
  try {
    wal = fs.statSync(`${cfg.dbPath}-wal`).size;
  } catch {
    /* 没有 -wal 就是 0；保留 -1 表示读不到 */
  }
  let ck = null;
  try {
    ck = typeof cfg.checkpoint === 'function' ? cfg.checkpoint() : null;
  } catch (e) {
    ck = { error: e.message };
  }
  return { wal, ck };
}

function onWorkerTimeout(entry) {
  // 软超时：只让本次请求失败，worker 继续把查询跑完。
  // 换新 worker 会让缓存和页全部冷掉，下一次只会更慢（15s 螺旋）。
  const duration = Date.now() - entry.dispatchedAt;
  const { wal, ck } = walInfo();
  const what = entry.kind === 'export' ? `导出 ${entry.payload.kind}` : `q=${entry.payload.q || ''}`;
  if (inflight === entry) inflight = null;
  if (entry.timeoutTimer) {
    clearTimeout(entry.timeoutTimer);
    entry.timeoutTimer = null;
  }
  finish(entry, err('timeout', '检索超时'));
  abandoned.set(entry.id, entry);
  log(
    `[检索] 请求超时 ${entry.timeoutMs}ms（${what}，执行 ${duration}ms），worker 保留继续跑；` +
      `queued=${queue.length} workerState=${state} abandoned=${abandoned.size} wal=${wal}B checkpoint=${JSON.stringify(ck)}`
  );
  drain();
}

/** 硬超时：查询确实卡死（默认 90s）才终结 worker。 */
function onHardTimeout(entry) {
  if (!abandoned.has(entry.id) && inflight !== entry) return;
  abandoned.delete(entry.id);
  if (inflight === entry) {
    inflight = null;
    finish(entry, err('timeout', '检索超时'));
  }
  const current = entry.worker || worker;
  if (current) {
    // 只杀这一个请求所属的 worker，不能误伤已经补建的新 worker。
    if (!dying.has(current)) {
      dying.set(current, { at: Date.now() });
      current.terminate().catch(() => {});
    }
    if (worker === current) {
      if (inflight) {
        const other = inflight;
        inflight = null;
        finish(other, err('timeout', '检索超时'));
      }
      worker = null;
      state = 'starting';
    }
  }
  log(`[检索] 查询超过 ${entry.hardMs || cfg.hardKillMs}ms 未返回，终结 worker；dying=${dying.size}`);
  if (worker === null && dying.size >= cfg.maxDying) {
    rejectQueue('busy', '检索忙，请稍后重试');
    const waiters = readyWaiters;
    readyWaiters = [];
    for (const w of waiters) w(false);
    return;
  }
  if (worker === null) {
    setTimeout(() => {
      if (state !== 'stopped' && !worker) spawn();
    }, 50);
  }
}

function onWorkerFailure(reason) {
  if (state === 'stopped') return;
  const previous = state;
  state = 'unavailable';
  if (previous === 'ready' || previous === 'starting') {
    log(`[检索] worker 不可用：${reason}`);
  }
  if (inflight) {
    const entry = inflight;
    inflight = null;
    finish(entry, err('unavailable', '检索暂不可用'));
  }
  clearAbandoned();
  const current = worker;
  worker = null;
  if (current) {
    dying.set(current, { at: Date.now() });
    current.terminate().catch(() => {});
  }
  const waiters = readyWaiters;
  readyWaiters = [];
  for (const w of waiters) w(false);
  scheduleRetry();
}

function trySpawn() {
  if (state === 'stopped' || worker) return;
  if (dying.size >= cfg.maxDying) return; // 等旧线程退出后再建
  spawn();
}

function scheduleRetry() {
  if (state === 'stopped' || retryTimer) return;
  const delay = retryFails >= cfg.slowAfterFails ? cfg.retrySlowMs : retryDelay;
  retryFails += 1;
  retryDelay = Math.min(retryDelay * 2, cfg.retryMaxMs);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (state !== 'stopped') trySpawn();
  }, delay);
}

function onMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ready') {
    log(`[检索] worker 就绪 pid=${msg.pid}`);
    setReady();
    return;
  }
  if (msg.type === 'fatal') {
    onWorkerFailure(`worker 启动失败：${msg.error}`);
    return;
  }
  if (msg.type === 'invalidated') return;

  if (msg.id != null) {
    const entry = inflight;
    if (!entry || entry.id !== msg.id) {
      // 软超时后返回的结果：清掉 hardKill 计时，worker 继续服务。
      const ab = abandoned.get(msg.id);
      if (ab) {
        if (ab.hardTimer) {
          clearTimeout(ab.hardTimer);
          ab.hardTimer = null;
        }
        abandoned.delete(msg.id);
        log(`[检索] 超时请求已跑完 id=${msg.id}（worker 保持热）`);
        drain();
      }
      return;
    }
    inflight = null;
    if (entry.hardTimer) {
      clearTimeout(entry.hardTimer);
      entry.hardTimer = null;
    }
    if (msg.ok) {
      if (entry.kind === 'search' && !firstSearchDone) {
        firstSearchDone = true;
        const ms = Date.now() - entry.dispatchedAt;
        if (ms > cfg.timeoutMs) log(`[检索] 冷启动首查 ${ms}ms`);
      }
      finish(entry, { ok: true, result: msg.result });
    } else {
      const text = String(msg.error || '');
      const busy = /SQLITE_BUSY|database is locked|database table is locked|busy/i.test(text);
      finish(entry, err(busy ? 'busy' : 'error', text || '检索失败'));
    }
    drain();
  }
}

function handleWorkerExit(w, code) {
  if (dying.has(w)) {
    const info = dying.get(w);
    dying.delete(w);
    log(`[检索] 旧 worker 退出，僵尸存活 ${Date.now() - info.at}ms（dying=${dying.size}）`);
    // 之前因为僵尸占满上限而没新建的，现在补上。
    if (!worker && state === 'starting') trySpawn();
    return;
  }
  if (w !== worker) return;
  worker = null;
  if (state === 'stopped') return;
  onWorkerFailure(`worker 退出 code=${code}`);
}

function spawn() {
  if (state === 'stopped' || worker) return;
  state = 'starting';
  let self;
  try {
    self = new Worker(WORKER_FILE, {
      workerData: { dbPath: cfg.dbPath, test: cfg.test === true || process.env.DANMU_SEARCH_TEST === '1' },
    });
  } catch (e) {
    onWorkerFailure(`worker 创建失败：${e.message}`);
    return;
  }
  worker = self;
  // 事件回调绑定到「这一个」worker：重建后旧实例的 exit/消息不能把新实例判死。
  self.on('message', (m) => {
    if (self !== worker) return;
    onMessage(m);
  });
  self.on('error', (e) => {
    if (dying.has(self)) return;
    if (self !== worker) return;
    onWorkerFailure(`worker 错误：${e.message}`);
  });
  self.on('exit', (code) => handleWorkerExit(self, code));
}

function dispatch(entry) {
  clearQueueTimers(entry);
  entry.dispatched = true;
  entry.dispatchedAt = Date.now();
  inflight = entry;
  entry.worker = worker;
  entry.timeoutTimer = setTimeout(() => onWorkerTimeout(entry), entry.timeoutMs);
  // 冷启动/预热未完成时，单次查询本来就可能跑几十秒（1.3GB 冷盘实测 26–49s）；
  // 这段窗口的硬杀阈值必须跟首查预算对齐，否则 90s 一到又把 worker 杀掉，回到 503 螺旋。
  const preWarm = warmState === 'pending' || warmState === 'running' || !firstSearchDone || Date.now() < coldUntil;
  const hardMs = preWarm
    ? Math.max(cfg.hardKillMs, entry.timeoutMs || 0, cfg.firstTimeoutMs)
    : Math.max(cfg.hardKillMs, entry.timeoutMs || 0);
  entry.hardMs = hardMs;
  entry.hardTimer = setTimeout(() => onHardTimeout(entry), hardMs);
  const ftsReady = !!(cfg.store && cfg.store._ftsReady);
  const msg =
    entry.kind === 'export'
      ? { id: entry.id, type: 'export', params: entry.payload, ftsReady }
      : { id: entry.id, type: 'search', payload: entry.payload, ftsReady };
  try {
    worker.postMessage(msg);
  } catch (e) {
    onWorkerFailure(`派发失败：${e.message}`);
  }
}

function drain() {
  while (state === 'ready' && !inflight && abandoned.size === 0 && queue.length) {
    const entry = queue.shift();
    dispatch(entry);
  }
}

/**
 * 统一的排队/派发入口。
 * - unavailable 时立即 503：排队等 10 秒再报「排队超时」会把「服务挂了」说成「忙」。
 * - dying 到上限时立即 503 busy，不排队。
 * - 超时预算：首次检索之前用 firstTimeoutMs（默认 60s），成功一次后回到 timeoutMs（15s）。
 */
function run(kind, payload, timeoutMs) {
  return new Promise((resolve) => {
    if (state === 'stopped') {
      resolve(err('unavailable', '检索已停止'));
      return;
    }
    if (state === 'unavailable') {
      resolve(err('unavailable', '检索暂不可用'));
      return;
    }
    if (dying.size >= cfg.maxDying) {
      resolve(err('busy', '检索忙，请稍后重试'));
      return;
    }
    const entry = {
      id: ++seq,
      kind,
      payload: payload || {},
      timeoutMs: timeoutMs || cfg.timeoutMs,
      resolve,
      waitTimer: null,
      timeoutTimer: null,
      dispatched: false,
      dispatchedAt: 0,
    };
    if (state === 'ready' && !inflight && abandoned.size === 0) {
      dispatch(entry);
      return;
    }
    if (queue.length >= cfg.queueLimit) {
      resolve(err('busy', '检索排队已满'));
      return;
    }
    const cold =
      warmState === 'pending' || warmState === 'running' || Date.now() < coldUntil;
    const waitBudget = cold ? cfg.firstTimeoutMs : cfg.queueWaitMs;
    entry.queuedAt = Date.now();
    entry.waitTimer = setTimeout(() => {
      dropFromQueue(entry);
      resolve(err('queueTimeout', '检索排队超时'));
    }, waitBudget);
    entry.waitTimer.unref?.();
    queue.push(entry);
  });
}

function search(payload) {
  // 预热没完成前给足预算并排队：这时查询要读全库，15s/30s 天然不够。
  const warm = warmState === 'pending' || warmState === 'running' || !firstSearchDone || Date.now() < coldUntil;
  const budget = warm ? cfg.firstTimeoutMs : cfg.timeoutMs;
  return run('search', payload, budget);
}

function exportCsv(params) {
  return run('export', params, cfg.exportTimeoutMs);
}

function invalidate() {
  // 主线程自己还有画像缓存；检索缓存现在整体在 worker 里。
  analysis.clearCaches();
  if (worker && state === 'ready') {
    try {
      worker.postMessage({ type: 'invalidate' });
    } catch {
      /* worker 刚好退出，退避路径会处理 */
    }
  }
}

/** 手动工具：库文件被替换后调用。日常导入/清理走 invalidate 即可（原地合并/删除）。 */
function restart() {
  if (state === 'stopped') return;
  if (inflight) {
    const entry = inflight;
    inflight = null;
    finish(entry, err('unavailable', '检索服务重启中'));
  }
  clearAbandoned();
  const current = worker;
  worker = null;
  if (current) {
    dying.set(current, { at: Date.now() });
    current.terminate().catch(() => {});
  }
  state = 'starting';
  retryFails = 0;
  retryDelay = cfg.retryFirstMs;
  trySpawn();
}

function stop() {
  state = 'stopped';
  const waiters = readyWaiters;
  readyWaiters = [];
  for (const w of waiters) w(false);
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (warmTimer) {
    clearTimeout(warmTimer);
    warmTimer = null;
  }
  if (warmWorker) {
    try {
      warmWorker.terminate();
    } catch {
      /* ignore */
    }
    warmWorker = null;
  }
  if (inflight) {
    const entry = inflight;
    inflight = null;
    finish(entry, err('unavailable', '检索已停止'));
  }
  clearAbandoned();
  const current = worker;
  worker = null;
  if (current) current.terminate().catch(() => {});
  for (const entry of queue.splice(0)) {
    finish(entry, err('unavailable', '检索已停止'));
  }
}

function init(options = {}) {
  coldUntil = Date.now() + (Number.isFinite(options.coldMs) && options.coldMs >= 0 ? options.coldMs : 6 * 60 * 1000);
  cfg = {
    ...DEFAULTS,
    ...(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? { timeoutMs: options.timeoutMs } : {}),
    ...(Number.isFinite(options.firstTimeoutMs) && options.firstTimeoutMs > 0
      ? { firstTimeoutMs: options.firstTimeoutMs }
      : {}),
    ...(Number.isFinite(options.queueLimit) && options.queueLimit > 0 ? { queueLimit: options.queueLimit } : {}),
    ...(Number.isFinite(options.queueWaitMs) && options.queueWaitMs > 0 ? { queueWaitMs: options.queueWaitMs } : {}),
    ...(Number.isFinite(options.exportTimeoutMs) && options.exportTimeoutMs > 0
      ? { exportTimeoutMs: options.exportTimeoutMs }
      : {}),
    dbPath: options.dbPath,
    checkpoint: options.checkpoint,
    test: options.test === true,
  };
  if (typeof options.log === 'function') log = options.log;
  if (!cfg.dbPath) throw new Error('search-service: 缺少 dbPath');
  // init 也可以用来在 stop() 之后重启一个实例；stop 是终止态，这里要显式复位。
  state = 'idle';
  firstSearchDone = false;
  warmCursor = 0;
  warmDone = false;
  cfg.store = options.store || null;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  retryDelay = cfg.retryFirstMs;
  retryFails = 0;
  spawn();
}

module.exports = { init, search, exportCsv, invalidate, restart, stop, whenReady, getState, startWarm, DEFAULTS };
