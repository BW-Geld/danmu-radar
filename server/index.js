'use strict';

/** 本地 HTTP 服务：REST API + SSE 实时推送 + 静态页面。 */

const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

const { Store } = require('./db');
const { Collector } = require('./collector');
const { normalize } = require('./text');
const analysis = require('./analysis');
const searchService = require('./search-service');
const statsService = require('./stats-service');
const ckptService = require('./ckpt-service');
const ftsService = require('./fts-service');
const floodService = require('./flood-service');
const lexicon = require('./lexicon');
const vod = require('./vod');
const douyu = require('./douyu');
const hl = require('./highlights');
const library = require('./library');
const { PRESETS } = require('./affixes');
const COPY = require('../shared/copy');
const startupGuard = require('./startup-guard');
const timing = require('./timing');
const { startWatchdog, phase } = require('./watchdog');
const { PH } = require('./phases');
const { monitorEventLoopDelay } = require('node:perf_hooks');

// ---- 0.7.1 观测：只记录，不改行为 ----
// stdout/stderr 在 Windows 上指向文件时是同步写；慢写会让整个事件循环停住。
const rawLog = console.log.bind(console);
const rawWarn = console.warn.bind(console);
const rawErr = console.error.bind(console);
function wrapConsole(raw, tag) {
  return (...args) => {
    const t = Date.now();
    raw(...args);
    const ms = Date.now() - t;
    if (ms > 200) raw(`[log慢] ${tag} ${ms}ms`);
  };
}
console.log = wrapConsole(rawLog, 'stdout');
console.warn = wrapConsole(rawWarn, 'stderr');
console.error = wrapConsole(rawErr, 'stderr');

// 事件循环延迟：max 也跳 10s = 主线程被占；max 几十 ms = 进程在等 I/O。
const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();
setInterval(() => {
  const m = process.memoryUsage();
  rawLog(
    `[eld] p50=${(eld.percentile(50) / 1e6).toFixed(1)} p99=${(eld.percentile(99) / 1e6).toFixed(1)} max=${(eld.max / 1e6).toFixed(0)}ms heap=${(m.heapUsed / 1048576).toFixed(0)}MB`
  );
  eld.reset();
}, 60000).unref();

const HOST = process.env.DANMU_HOST || '127.0.0.1';
const PORT = Number(process.env.DANMU_PORT || 7788);
const UPLOAD_LIMIT = Math.max(1, Number(process.env.DANMU_UPLOAD_LIMIT) || 512 * 1024 * 1024);
const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'web');
const ALLOWED_HOSTNAMES = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  String(HOST || '').replace(/^\[|\]$/g, '').toLowerCase(),
]);
// DANMU_HOST=0.0.0.0 / :: 时显式允许从本机网卡地址访问（局域网打开页面仍是原有能力）。
// 只放本机实际网卡地址，不放任意私网网段，DNS rebinding 仍被 Host 校验挡住。
if (['0.0.0.0', '::', '[::]'].includes(String(HOST || '').toLowerCase())) {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      const addr = String((ni && ni.address) || '').replace(/^\[|\]$/g, '').toLowerCase();
      if (addr) ALLOWED_HOSTNAMES.add(addr);
    }
  }
}

function hostnameAllowed(hostname) {
  const name = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return ALLOWED_HOSTNAMES.has(name);
}

/**
 * 本地服务没有鉴权，DNS rebinding / 跨站表单能直接打进来。
 * 只接受本机 Host；带 Origin 的请求必须是同源；无 Origin 的状态变更还要求 JSON。
 */
function checkRequestOrigin(req) {
  const origin = req.headers.origin;
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site') return { ok: false, status: 403, error: 'cross-site request blocked' };
  if (origin != null) {
    let o;
    try {
      o = new URL(String(origin));
    } catch {
      return { ok: false, status: 403, error: 'bad origin' };
    }
    if ((o.protocol !== 'http:' && o.protocol !== 'https:') || !hostnameAllowed(o.hostname)) {
      return { ok: false, status: 403, error: 'origin not allowed' };
    }
    const reqHost = String(req.headers.host || '').toLowerCase();
    if (!reqHost || o.host.toLowerCase() !== reqHost) {
      return { ok: false, status: 403, error: 'cross-origin request blocked' };
    }
    return { ok: true };
  }
  const method = String(req.method || '').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return { ok: true };
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.startsWith('application/json')) {
    return { ok: false, status: 415, error: '请求需要 Content-Type: application/json' };
  }
  return { ok: true };
}

// 兜底：采集型服务不能让一次请求的异常带走整个进程。
// 未处理的 Promise 失败只记堆栈（通常是单个请求/单个 worker 的失败）；
// 未捕获异常记完整堆栈后退出，交给看门狗重启——带半截状态继续跑更危险。
let rejectionCount = 0;
let rejectionWindowAt = Date.now();
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.stack ? err.stack : err);
  const now = Date.now();
  if (now - rejectionWindowAt > 5 * 60 * 1000) {
    rejectionWindowAt = now;
    rejectionCount = 0;
  }
  rejectionCount += 1;
  // 单个请求失败只记日志；5 分钟内成片失败说明状态已坏，交给看门狗重启。
  if (rejectionCount > 20) {
    console.error(`[unhandledRejection] 5 分钟内 ${rejectionCount} 次，进程退出交由看门狗重启`);
    setTimeout(() => process.exit(1), 100);
  }
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.stack ? err.stack : err);
  setTimeout(() => process.exit(1), 100);
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** YYYY-MM-DD → 本地时区那一天的 [from, to)；缺省是今天 */
function dayRange(input) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(input || ''));
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
  d.setHours(0, 0, 0, 0);
  const from = d.getTime();
  const pad = (x) => String(x).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return { from, to: from + 24 * 3600 * 1000, date };
}

const bootLock = startupGuard.acquireStartupLock();
process.on('exit', () => {
  try {
    bootLock.release();
  } catch {
    /* ignore */
  }
  try {
    watchdog.stop();
    timing.close();
  } catch {
    /* ignore */
  }
});
const watchdog = startWatchdog(path.join(startupGuard.dataDir(), 'freeze.log'), {
  dbPath: process.env.DANMU_DB || path.join(startupGuard.dataDir(), 'danmaku.db'),
});

// 卡住时「谁在飞行中」：只跟踪 /api 请求，SSE 不算。典型情况下 0~1 条。
const inflight = new Map();
let inflightSeq = 0;
function trackStart(p) {
  const token = ++inflightSeq;
  const t0 = Date.now();
  inflight.set(token, { p, t0 });
  if (inflight.size === 1) watchdog.setInflight(p, t0);
  return token;
}
function trackEnd(token) {
  if (!inflight.delete(token)) return;
  if (inflight.size === 0) watchdog.clearInflight();
}
timing.logParent();
timing.mark('before-store');
const store = new Store();

/** 正常退出标记：外部看门狗据此暂停自动拉起，避免「用户关了又自己开」。 */
const stoppedFlagPath = () => path.join(path.dirname(store.path), 'stopped.flag');
function markStopped(reason) {
  try {
    fs.writeFileSync(stoppedFlagPath(), `${new Date().toISOString()} ${reason}\n`, 'utf8');
  } catch {
    /* 磁盘不可写时不影响退出 */
  }
}
function clearStoppedFlag() {
  try {
    fs.unlinkSync(stoppedFlagPath());
  } catch {
    /* 本来就不存在 */
  }
}
store.open();
timing.mark('store-open');

// 测试/探针用：只打印「打算怎么打开界面」，不真的拉窗口
const DRY_RUN = process.env.DANMU_DRY === '1';
// 临时实例（7799/包冒烟）用：不碰系统托盘，避免 killTrayProcesses() 误杀 live 的托盘
const NO_TRAY = process.env.DANMU_NO_TRAY === '1';
let noTrayLogged = false;

/**
 * 清检索/画像缓存：检索缓存整体在 worker 里，主线程只清自己那份画像缓存。
 * 所有「库内容变了」的路径（导入、清理、派生重建）都必须走这里。
 */
function clearSearchCaches() {
  analysis.clearCaches();
  searchService.invalidate();
}

/** 所有会改库内容的接口共用的失效流程：搜索/画像/统计/房间汇总/SSE。 */
function afterWrite({ userIndex = false, rooms = true, stats = true } = {}) {
  clearSearchCaches();
  if (stats) {
    store.invalidateStats();
    statsService.refresh();
  }
  if (userIndex) store.invalidateUserIndex();
  if (rooms) {
    statsService.refreshRooms();
    broadcast('rooms', roomListFull());
  }
  if (stats) broadcast('stats', statsService.get());
}

// ---------------------------------------------------------------- 界面偏好
// 时间线选区这类「应该跨窗口一致」的小状态放服务端，而不是 localStorage：
// 独立窗口用的是自己的 data/window-profile，和浏览器 profile 不是同一份存储。
function readPrefs() {
  try {
    const obj = JSON.parse(store.metaGet('prefs') || '{}');
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function writePrefs(prefs) {
  const out = {};
  const tl = (prefs && prefs.tlsel) || {};
  const keys = Object.keys(tl).slice(-400); // 只留最近 400 个选区，别让 meta 无限涨
  const slim = {};
  for (const k of keys) {
    const v = tl[k] || {};
    const a = Number(v.a);
    const b = Number(v.b);
    if (Number.isFinite(a) && Number.isFinite(b)) slim[k] = { a, b };
  }
  out.tlsel = slim;
  // 折叠状态前端一直在读，之前 writePrefs 会把它丢掉；顺手保留。
  const fold = prefs && prefs.fold;
  if (fold && typeof fold === 'object') {
    const fslim = {};
    for (const k of Object.keys(fold).slice(0, 100)) fslim[k] = !!fold[k];
    out.fold = fslim;
  }
  // 排行榜「前多少」：持久化到服务端，独立窗口/浏览器都能读到。
  const lim = Math.round(Number(prefs && prefs.boardLimit));
  if (Number.isFinite(lim) && lim > 0) out.boardLimit = Math.max(1, Math.min(500, lim));
  store.metaSet('prefs', JSON.stringify(out));
}

const collector = new Collector(store, {
  onLog: (msg) => console.log(`[${new Date().toLocaleTimeString('zh-CN')}] ${msg}`),
});

// ---------------------------------------------------------------- 界面设置
// 用户可以在设置页选「独立窗口」还是「浏览器标签」，以及关窗口时要不要停采集。
const UI_DEFAULTS = { windowMode: 'app', stopOnWindowClose: true, graceSec: 30, closeAction: 'tray' };

function getUISettings() {
  let saved = {};
  try {
    saved = JSON.parse(store.metaGet('ui') || '{}');
  } catch {
    saved = {};
  }
  const s = { ...UI_DEFAULTS, ...saved };
  if (s.windowMode !== 'app' && s.windowMode !== 'browser') s.windowMode = 'app';
  s.graceSec = Math.max(5, Math.min(600, Number(s.graceSec) || UI_DEFAULTS.graceSec));
  s.stopOnWindowClose = s.stopOnWindowClose !== false;
  if (s.closeAction !== 'stop') s.closeAction = 'tray'; // 关窗口后默认缩到托盘
  return s;
}

function saveUISettings(patch = {}) {
  // 只合并显式传入的字段：局部 patch（比如只改 closeAction）不该把 windowMode 重置成默认值
  const next = { ...getUISettings() };
  for (const k of ['windowMode', 'stopOnWindowClose', 'graceSec', 'closeAction']) {
    if (patch[k] !== undefined) next[k] = patch[k];
  }
  if (next.windowMode !== 'app' && next.windowMode !== 'browser') next.windowMode = 'app';
  next.graceSec = Math.max(5, Math.min(600, Number(next.graceSec) || UI_DEFAULTS.graceSec));
  next.stopOnWindowClose = next.stopOnWindowClose !== false;
  if (next.closeAction !== 'stop') next.closeAction = 'tray';
  store.metaSet('ui', JSON.stringify(next));
  return next;
}

function loadUserLexicon() {
  const file = path.join(ROOT, 'data', 'lexicon.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const extra = JSON.parse(raw);
    lexicon.load(extra);
    console.log(`[词表] 已加载自定义词表 ${file}`);
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[词表] 读取失败：${err.message}`);
    lexicon.load(null);
  }
}
loadUserLexicon();

// ---------------------------------------------------------------- 自动清理
// README 承诺「默认保留 90 天」，那就得真的定时执行，而不是等用户点按钮。
// retentionDays = 0 表示永久保留：不自动删除任何东西。
let RETENTION_DAYS = Number(process.env.DANMU_RETENTION || store.metaGet('retentionDays') || 90);
if (!Number.isFinite(RETENTION_DAYS) || RETENTION_DAYS < 0) RETENTION_DAYS = 90;

// 所有会搬动/删除大量数据的任务共用一把锁：自动清理、日期清理、库包导入导出、
// 弹幕潮重建。固定「先拿锁、再做」的顺序，锁内不再嵌套另一把维护锁。
let maintenanceBusy = null;
function beginMaintenance(kind) {
  if (maintenanceBusy) return false;
  maintenanceBusy = { kind, startedAt: Date.now() };
  return true;
}
function endMaintenance() {
  maintenanceBusy = null;
}
function maintenanceError() {
  return maintenanceBusy
    ? `维护任务进行中（${maintenanceBusy.kind}），请稍后再试`
    : '维护任务进行中，请稍后再试';
}

async function autoPrune() {
  if (!beginMaintenance('auto-prune')) {
    console.warn('[维护] 自动清理跳过：其他维护任务未完成');
    return;
  }
  const startedAt = Date.now();
  try {
    if (RETENTION_DAYS <= 0) {
      // 永久保留：仍然记一次检查时间，界面上能看出定时器是活的
      store.metaSet('last_prune_at', String(Date.now()));
      return;
    }
    const removed = await store.prune(RETENTION_DAYS);
    store.metaSet('last_prune_at', String(Date.now()));
    if (removed > 0) {
      afterWrite({ userIndex: true });
      console.log(`[维护] 自动清理 ${removed} 条超过 ${RETENTION_DAYS} 天的弹幕`);
    }
  } catch (err) {
    console.warn(`[维护] 自动清理失败：${err.message}`);
  } finally {
    endMaintenance();
    const ms = Date.now() - startedAt;
    if (ms >= 1000) console.log(`[维护] 自动清理耗时 ${ms}ms`);
  }
}

/** 运行时观测：SSE 连接数、待落库缓冲、WAL 大小、内存。挂机测试时看这些，才知道"稳不稳"。 */
function runtimeInfo() {
  let walBytes = 0;
  try {
    walBytes = fs.statSync(store.path + '-wal').size;
  } catch {
    /* WAL 不存在就是 0 */
  }
  const mem = process.memoryUsage();
  let lateFrames = 0;
  for (const entry of collector.clients.values()) {
    lateFrames += (entry.client && entry.client.stats && entry.client.stats.lateFrames) || 0;
  }
  return {
    sseClients: clients.size,
    sseDropped: sseDroppedClients,
    buffered: (collector.buffer || []).length,
    bufferDropped: collector.overflowDropped || 0,
    dropped: collector.dropped || 0,
    replayDropped: collector.replayDropped || 0,
    lateFrames,
    recentSeen: (collector.recent || new Map()).size,
    floodKept: collector.floodKept || 0,
    gapsWritten: collector.gapsWritten || 0,
    dupesStored: store.dupesCount(Date.now() - 86400000),
    replayLog: (collector.replayLog || []).slice(-5),
    walBytes,
    rssBytes: mem.rss,
    heapUsed: mem.heapUsed,
    uptimeSec: Math.round(process.uptime()),
    lastPruneAt: Number(store.metaGet('last_prune_at')) || null,
    retentionDays: RETENTION_DAYS,
  };
}

setTimeout(autoPrune, 60 * 1000).unref();
setInterval(autoPrune, 12 * 3600 * 1000).unref();

/** 回填 topic / stem（老库一次性），再定时重建弹幕潮事件 */
let backfillBusy = false;
function backfillDerived({ force = false, lockHeld = false, pending = false } = {}) {
  if (backfillBusy) {
    console.warn('[维护] 回填跳过：上一轮未完成');
    return Promise.resolve({ ok: false, skipped: 'busy' });
  }
  if (floodBusy || (!lockHeld && maintenanceBusy)) {
    console.warn('[维护] 回填跳过：其它维护任务进行中');
    return Promise.resolve({ ok: false, skipped: 'maintenance' });
  }
  backfillBusy = true;
  const startedAt = Date.now();
  timing.mark('backfill-worker-start');
  return new Promise((resolve) => {
    let worker = null;
    let done = false;
    let lastLog = 0;
    const finish = (ok, detail = '', total = 0) => {
      if (done) return;
      done = true;
      backfillBusy = false;
      const ms = Date.now() - startedAt;
      if (ms >= 1000) console.log(`[维护] 回填耗时 ${ms}ms${detail ? ` ${detail}` : ''}`);
      timing.mark('backfill-worker-done', `${ms}ms ${detail}`);
      resolve({ ok, detail, total });
    };
    try {
      worker = new Worker(path.join(__dirname, 'backfill-worker.js'), {
        workerData: { dbPath: store.path, batch: 500, force: !!force, pending: !!pending },
      });
    } catch (err) {
      console.warn(`[维护] 回填 worker 启动失败：${err.message}`);
      finish(false, 'worker-start-failed');
      return;
    }
    worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'batch') {
        // 全项目唯一的写者就是主线程：worker 只给行，这里 200 行一个小事务写回。
        try {
          const n = store.applyTopicRows(msg.rows);
          if (msg.total - lastLog >= 50000) {
            lastLog = msg.total;
            console.log(`[维护] 回填进度 ${msg.total} 条`);
          }
          if (n) worker.postMessage('ack');
          else worker.postMessage('ack');
        } catch (err) {
          console.warn(`[维护] 回填写入失败：${err.message}`);
          worker.postMessage('ack');
        }
        return;
      }
      if (msg.type === 'done') {
        if (msg.total) {
          store.metaSet('topic_v1', String(Date.now()));
          console.log(`[维护] 回填词条分类 ${msg.total} 条`);
        }
        finish(true, `total=${msg.total}`, msg.total);
        return;
      }
      if (msg.type === 'error') {
        console.warn(`[维护] 回填失败：${msg.error}`);
        finish(false, 'worker-error');
      }
    });
    worker.on('error', (err) => {
      console.warn(`[维护] 回填 worker 失败：${err.message}`);
      finish(false, 'worker-crash');
    });
    worker.on('exit', (code) => {
      if (!done) {
        if (code !== 0) console.warn(`[维护] 回填 worker 退出 code=${code}`);
        finish(code === 0, `exit=${code}`);
      }
    });
    worker.unref();
  });
}

let floodBusy = false;
async function runFloodJob({ since = 0, rid = 0, minUsers = 3, minCount = 6, timeoutMs } = {}) {
  if (floodBusy) {
    const err = new Error('弹幕潮重建正在进行');
    err.code = 'FLOOD_BUSY';
    throw err;
  }
  floodBusy = true;
  const s = Number(since) || 0;
  const limit = timeoutMs || (s ? 10 * 60 * 1000 : 15 * 60 * 1000);
  try {
    // 慢读在 worker 里；主线程只做最后的 DELETE + 36 行 INSERT（短事务，唯一写者）。
    const r = await floodService.compute({
      dbPath: store.path,
      opts: { since: s, rid: Number(rid) || 0, minUsers: Number(minUsers) || 3, minCount: Number(minCount) || 6 },
      timeoutMs: limit,
    });
    const w = store._applyFloodEvents(r);
    return { ...r, ...w };
  } finally {
    floodBusy = false;
  }
}

function autoFloods() {
  if (backfillBusy) {
    console.warn('[维护] 弹幕潮重建跳过：回填进行中');
    return;
  }
  if (maintenanceBusy) {
    console.warn(`[维护] 弹幕潮重建跳过：${maintenanceBusy.kind} 进行中`);
    return;
  }
  if (floodBusy) {
    console.warn('[维护] 弹幕潮重建跳过：上一轮未完成');
    return;
  }
  const startedAt = Date.now();
  runFloodJob({ since: Date.now() - 20 * 60000 })
    .then((r) => {
      if (r.events) console.log(`[维护] 弹幕潮事件 ${r.events} 个（候选桶 ${r.candidates}）`);
    })
    .catch((err) => console.warn(`[维护] 弹幕潮重建失败：${err.message}`))
    .finally(() => {
      const ms = Date.now() - startedAt;
      if (ms >= 1000) console.log(`[维护] 弹幕潮重建耗时 ${ms}ms`);
    });
}

// 回填的 SELECT 在冷缓存下会全表扫（实测 32s）；延后 60 秒，避开启动高峰。
setTimeout(() => {
  backfillDerived()
    .catch((err) => console.warn(`[维护] 回填失败：${err.message}`))
    .then(() => setTimeout(() => autoFloods(), 3 * 60 * 1000).unref());
}, 20 * 1000).unref();
setInterval(autoFloods, 5 * 60 * 1000).unref();

// 看点：斗鱼只给「最近一场」，所以后台定期给在播房间存一次快照；
// 新 hl_id 入库时通过 SSE 通知前端；连续两次观察到非在播才补拉 final。
const HL_SWEEP_MS = hl.envInt('DANMU_HL_SWEEP_MS', hl.DEFAULT_SWEEP_MS, 5000);
const HL_CONFIRM_MS = hl.envInt('DANMU_HL_OFFLINE_CONFIRM_MS', hl.DEFAULT_CONFIRM_MS, 1000);
setTimeout(() => {
  highlightsSweep().catch(() => {});
}, 90 * 1000).unref();
setInterval(() => {
  highlightsSweep().catch(() => {});
}, HL_SWEEP_MS).unref();

// ---------------------------------------------------------------- SSE

const clients = new Set();
// 慢客户端保护：Node 的 res.write() 不等人，客户端不读时会在进程里越堆越多。
// 超过 2MB 未发完就直接断开这条 SSE，让前端重连后重新拉快照，宁可丢实时帧也不拖垮服务。
const SSE_MAX_BUFFER = 2 * 1024 * 1024;
let sseDroppedClients = 0;
// 看点列表的短期缓存：key=rid，value={ at }
const hlCache = new Map();
// 每个房间的看点状态：{ live, offlineSince, finalized, firstSeenAt, lastSeenAt, lastIds, lastShowId }
const hlState = new Map();
// 5 秒补跑只对触发 offline 的那个 rid 生效，所以 timer 也按 rid 分开。
const hlFinalTimers = new Map();

/**
 * 拉一次某房间的看点并落库。斗鱼这个接口永远返回「最近一场」的全部看点，
 * 所以每拉一次就是这份快照；下播时用 final=true 再拉一次收尾。
 */
async function pullHighlights(rid, { final = false, finalIds = null } = {}) {
  const startedAt = Date.now();
  let data;
  try {
    data = await douyu.fetchHighlights(rid);
  } catch (err) {
    console.warn(`[看点] 拉取失败 rid=${rid} ${err.message}`);
    throw err;
  }
  const list = data && data.list ? data.list : [];
  const showId = data && data.play ? data.play.showId : '';
  const ids = list.map((it) => it && it.id).filter(Boolean).map(String);
  let added = 0;
  let changed = 0;
  if (list.length) {
    const saved = store.saveHighlights(rid, showId, list, { final });
    added = saved.added;
    changed = saved.changed;
    // 当前快照里没有、但本场之前已经见过的 hl_id，也要补上 final。
    if (final && finalIds && finalIds.size) {
      store.markHighlightsFinal(rid, { ids: [...finalIds] });
    }
  } else if (final) {
    const marked = store.markHighlightsFinal(rid, { ids: finalIds ? [...finalIds] : [] });
    if (!marked) {
      console.warn(`[看点] final 未命中 rid=${rid}${finalIds && finalIds.size ? '' : '（没有本场 hl_id 记录）'}`);
    }
  }
  hlCache.set(rid, { at: Date.now() });
  if (added > 0 || changed > 0) {
    broadcast('highlights', { rid: Number(rid), added, changed, at: Date.now() });
  }
  console.log(
    `[看点] rid=${rid} show=${showId || '-'} count=${list.length} added=${added} changed=${changed} final=${final ? 1 : 0} ${Date.now() - startedAt}ms`
  );
  return { count: list.length, showId, added, changed, ids };
}

function rememberHighlightIds(state, result) {
  if (!state.lastIds) state.lastIds = new Set();
  // showId 变了说明换场，旧场的 hl_id 不能带进本场 final。
  if (result.showId && state.lastShowId && result.showId !== state.lastShowId) {
    state.lastIds.clear();
  }
  for (const id of result.ids || []) state.lastIds.add(String(id));
  if (result.showId) state.lastShowId = result.showId;
}

/** 后台巡检：在播的定期拉；连续两次非在播才收尾。 */
let highlightsBusy = false;
let highlightPending = null; // 'all' | Set<rid>

function queueHighlightSweep(onlyRids) {
  if (onlyRids && onlyRids.size) {
    if (highlightPending === 'all') return;
    if (!highlightPending) highlightPending = new Set();
    for (const rid of onlyRids) {
      const id = Number(rid);
      if (id) highlightPending.add(id);
    }
  } else {
    highlightPending = 'all';
  }
}

async function highlightsSweep({ onlyRids = null } = {}) {
  if (highlightsBusy) {
    queueHighlightSweep(onlyRids);
    return;
  }
  highlightsBusy = true;
  const only = onlyRids && onlyRids.size ? new Set([...onlyRids].map(Number)) : null;
  const startedAt = Date.now();
  let rooms = [];
  let liveN = 0;
  let offlineN = 0;
  let failedN = 0;
  try {
    rooms = hl.selectHighlightRooms({
      collectorRooms: collector.list(),
      storedRooms: store.listRooms(),
      includeStored: process.env.DANMU_HL_INCLUDE_STORED === '1',
      onlyRids: only,
    });
    for (const room of rooms) {
      const rid = Number(room.rid);
      if (!rid) continue;
      let info;
      try {
        info = await douyu.fetchRoomInfo(rid);
      } catch (err) {
        failedN++;
        console.warn(`[看点] 巡检房间信息失败 rid=${rid} ${err.message}`);
        continue;
      }
      const live = hl.roomIsLive(info);
      const prev = hlState.get(rid);
      const obs = hl.observeRoom(prev, live, Date.now(), HL_CONFIRM_MS);
      const state = obs.state;
      state.lastIds = prev && prev.lastIds ? prev.lastIds : new Set();
      state.lastShowId = prev && prev.lastShowId ? prev.lastShowId : '';
      hlState.set(rid, state);
      if (!prev || prev.live !== live) {
        console.log(`[看点] 巡检 rid=${rid} live=${live}`);
      }

      if (live) {
        liveN++;
        try {
          const result = await pullHighlights(rid);
          rememberHighlightIds(state, result);
        } catch {
          /* 网络抖动忽略，下一轮再来 */
        }
      } else {
        offlineN++;
        if (obs.final) {
          try {
            const result = await pullHighlights(rid, {
              final: true,
              finalIds: new Set(state.lastIds || []),
            });
            rememberHighlightIds(state, result);
            hl.markFinalized(state);
            state.lastIds.clear();
            state.lastShowId = '';
          } catch {
            state.finalized = false;
          }
        }
      }
    }
  } finally {
    highlightsBusy = false;
    const ms = Date.now() - startedAt;
    console.log(
      `[看点] 巡检 ${rooms.length} 房间 live=${liveN} offline=${offlineN}` +
        `${failedN ? ` failed=${failedN}` : ''} ${ms}ms`
    );
    const pending = highlightPending;
    highlightPending = null;
    if (pending) {
      setImmediate(() => {
        highlightsSweep({ onlyRids: pending === 'all' ? null : pending }).catch(() => {});
      });
    }
  }
}

/** 停止/删除房间时补一次 final：只有「上次观察在播、现在不在播」才标。 */
async function finalizeRoomOnLeave(rid) {
  const id = Number(rid);
  const state = hlState.get(id);
  if (!id || !state || state.live !== 1) return;
  try {
    const info = await douyu.fetchRoomInfo(id);
    if (hl.roomIsLive(info)) {
      console.log(`[看点] 停止/删除 rid=${id} 仍在播，不标 final`);
      return;
    }
    const result = await pullHighlights(id, {
      final: true,
      finalIds: new Set(state.lastIds || []),
    });
    rememberHighlightIds(state, result);
    hl.markFinalized(state);
    state.live = 0;
    state.lastIds.clear();
    state.lastShowId = '';
    console.log(`[看点] 停止/删除 rid=${id} 已收尾 count=${result.count}`);
  } catch (err) {
    console.warn(`[看点] 停止/删除收尾失败 rid=${id} ${err.message}`);
  }
}

function scheduleHlFinal(rid) {
  const id = Number(rid);
  if (!id) return;
  const state = hlState.get(id);
  if (!state || state.live !== 1) return;
  const old = hlFinalTimers.get(id);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => {
    hlFinalTimers.delete(id);
    highlightsSweep({ onlyRids: new Set([id]) }).catch(() => {});
  }, 5000);
  timer.unref();
  hlFinalTimers.set(id, timer);
}

function cancelHlFinal(rid) {
  const id = Number(rid);
  const timer = hlFinalTimers.get(id);
  if (timer) clearTimeout(timer);
  hlFinalTimers.delete(id);
}
// 关窗口即停采集：只要界面连过、又全部断开，就开始倒计时
let uiAttached = false;
let graceSince = 0;
let appWindowChild = null;
// 我们主动关掉的旧窗口 pid：它的 exit 回调不能当成「用户关窗」
let closingAppWindowPid = 0;
// 正在通过接口拉界面：这期间浏览器早退（转交给旧实例、启动失败）不算用户关窗，
// 也别在 exit 回调里再补开一个，否则一次点击会开出两个窗口。
let openingUi = false;

/** 在采房间 + 只存在于数据库里的房间（如录播导入的占位房间） */
function roomList() {
  const live = collector.list();
  const liveIds = new Set(live.map((r) => Number(r.rid)));
  const extra = store
    .listRooms()
    .filter((r) => !liveIds.has(Number(r.rid)))
    .map((r) => ({
      rid: r.rid,
      name: r.name,
      owner: r.owner,
      avatar: r.avatar,
      status: r.status || 'saved',
      port: null,
      received: 0,
      chats: 0,
      reconnects: 0,
      since: r.added_at,
      stored: r.msg_count,
      live: false,
    }));
  return live.concat(extra);
}

/**
 * rooms 表里的房间 + 只在 messages 里留下痕迹的房间（房间记录被删掉时，
 * 历史数据还在——不能让人以为数据没了，也不能让它悄悄不再采集）。
 */
function roomListFull() {
  const list = roomList();
  const seen = new Set(list.map((r) => Number(r.rid)));
  // 房间汇总（全表按 rid 聚合）冷页能到 30 秒：只读缓存/持久化快照，绝不回退到同步查询。
  const summary = statsService.getRooms ? statsService.getRooms() : null;
  if (!summary) statsService.requestRooms();
  const counts = new Map();
  for (const o of summary || []) {
    counts.set(o.rid, o.n);
    if (seen.has(o.rid)) continue;
    list.push({
      rid: o.rid,
      name: o.name,
      owner: '',
      avatar: '',
      status: o.vodOnly ? 'vod' : 'archived',
      port: null,
      received: 0,
      chats: 0,
      reconnects: 0,
      since: o.last,
      stored: o.n,
      live: false,
      archived: !o.vodOnly,
    });
  }
  // rooms.msg_count 是「本进程写过的条数」，重加房间会归零；
  // 侧栏要显示的是「库里这个房间一共多少条」，所以统一用 messages 的真实计数。
  for (const r of list) {
    // 不在采集列表里的房间，status 可能是上次从斗鱼取到的 live/offline，
    // 直接显示出来会让人误以为还在采——统一改写成「未采集」。
    if (r.live === false && r.status !== 'stopped' && r.status !== 'vod' && r.status !== 'archived') {
      r.status = 'saved';
    }
    if (!summary) r.stored = null;
    else {
      const n = counts.get(Number(r.rid));
      r.stored = n != null ? n : 0;
    }
  }
  return list;
}

function sseWrite(res, payload) {
  if (res.destroyed || res.writableEnded) {
    clients.delete(res);
    return;
  }
  if ((res.writableLength || 0) > SSE_MAX_BUFFER) {
    sseDroppedClients++;
    clients.delete(res);
    try {
      res.destroy();
    } catch {
      /* 已断开 */
    }
    return;
  }
  try {
    res.write(payload);
  } catch {
    clients.delete(res);
    try {
      res.destroy();
    } catch {
      /* 已断开 */
    }
  }
}

function sseSend(res, event, data) {
  sseWrite(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(event, data) {
  // 同一个事件只序列化一次；慢客户端由 sseWrite 统一处理背压。
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) sseWrite(res, payload);
}

collector.on('messages', (rows) => {
  broadcast('messages', {
    rid: rows[0] && rows[0].rid,
    rows: rows.filter((r) => r.kind === 'chat').slice(-100),
    total: rows.length,
  });
});

collector.on('rooms', () => broadcast('rooms', roomListFull()));
collector.on('status', (st) => {
  broadcast('status', st);
  if (!st) return;
  const rid = Number(st.rid);
  if (st.state === 'offline') {
    // 只在上一轮巡检确认「在播」时补跑；只扫这个 rid，不重扫全量。
    scheduleHlFinal(rid);
  } else if (st.state === 'online') {
    cancelHlFinal(rid);
  }
});
collector.on('overflow', (info) => {
  console.warn(`[采集] 落库缓冲已满，丢弃最老 ${info.dropped} 条（累计 ${info.total} 条）`);
  broadcast('overflow', info);
});

// 库文件被外部删掉/挪走：采集已停，这里要把话说清楚——写日志、推给界面。
collector.on('dbgone', (err) => {
  console.error(`[严重] ${err.message}`);
  console.error('[严重] 已停止采集。把库文件放回原位（或从备份恢复）后重启程序即可继续。');
  broadcast('dbgone', { message: err.message, path: store.path || null, at: Date.now() });
});

// ---------------------------------------------------------------- helpers

function json(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(headers || {}),
  });
  res.end(body);
}

// ---------------------------------------------------------------- CSV 导出
// 表头/转义在 server\csv.js，和检索 worker 共用同一份；这里只剩写响应。

/** 文件名里的时间戳，例如 20261104-1650 */
function stamp() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
}

// ---------------------------------------------------------------- 按日期清理
const prunePreviews = new Map();
let pruneJob = null;

/** 严格解析 YYYY-MM-DD，避免 dayRange 把 2026-02-31 静默滚到 3 月。 */
function parseDayStrict(input) {
  const s = String(input || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error('日期格式应为 YYYY-MM-DD');
  const r = dayRange(s);
  if (r.date !== s) throw new Error(`日期不存在：${s}`);
  return r;
}

function pruneRangeFromQuery(q) {
  const fromDay = parseDayStrict(q.get('from'));
  const toDay = parseDayStrict(q.get('to'));
  const from = fromDay.from;
  const rawTo = toDay.to - 1;
  // 「含今天」不能封到未来 23:59:59，否则预览和执行之间新到的弹幕会一直让 token 失效。
  const to = Math.min(rawTo, Date.now());
  if (from > to) throw new Error('开始日期不能晚于结束日期');
  const rid = Number(q.get('rid')) || 0;
  if (rid < 0) throw new Error('房间号不合法');
  return { from, to, fromDay: fromDay.date, toDay: toDay.date, toCapped: to < rawTo, rid };
}

function pruneToken(preview) {
  const token = crypto.randomBytes(12).toString('hex');
  prunePreviews.set(token, { ...preview, at: Date.now() });
  while (prunePreviews.size > 20) {
    prunePreviews.delete(prunePreviews.keys().next().value);
  }
  return token;
}

async function backupBeforePrune() {
  const base = stamp();
  let dir = path.join(ROOT, '.dbbackup', base);
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(ROOT, '.dbbackup', `${base}-${i}`);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'danmaku.db');
  if (fs.existsSync(dest)) throw new Error('备份文件已存在：' + dest);
  try {
    const bytes = await new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'backup-worker.js'), {
        workerData: { dbPath: store.path, dest },
      });
      let settled = false;
      worker.once('message', (msg) => {
        if (settled) return;
        settled = true;
        if (msg && msg.ok) resolve(Number(msg.bytes) || 0);
        else reject(new Error((msg && msg.error) || '备份失败'));
      });
      worker.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      worker.once('exit', (code) => {
        if (settled) return;
        settled = true;
        reject(new Error('备份进程退出，code=' + code));
      });
    });
    pruneDbBackups(dir);
    return { path: dest, bytes };
  } catch (err) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** 只清理本程序自动生成的「时间戳目录 + danmaku.db」，不动 recycle.db/未知目录。 */
function pruneDbBackups(currentDir) {
  const keep = Math.max(0, Number(process.env.DANMU_DBBACKUP_KEEP) || 0);
  if (!keep) return; // 默认不自动删备份：与 AGENTS「.dbbackup 只增」一致，需要保留策略时显式设环境变量
  const root = path.join(ROOT, '.dbbackup');
  let names = [];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{8}-\d{4}(-\d+)?$/.test(d.name))
      .filter((d) => fs.existsSync(path.join(root, d.name, 'danmaku.db')))
      .map((d) => d.name)
      .sort();
  } catch {
    return;
  }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    if (path.join(root, name) === currentDir) continue;
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      console.log(`[清理] 删除旧数据库备份 ${name}（保留最近 ${keep} 份）`);
    } catch (err) {
      console.warn(`[清理] 旧备份 ${name} 删除失败：${err.message}`);
    }
  }
}

/** 写 worker 拼好的整份 CSV：按 1MB 切片写，避免一次 write 大字符串把背压绕过去。 */
async function sendCsvText(res, filename, text) {
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store',
  });
  const body = String(text || '');
  const step = 1024 * 1024;
  for (let i = 0; i < body.length; i += step) {
    if (res.destroyed || res.writableEnded) return;
    if (!res.write(body.slice(i, i + step))) {
      await Promise.race([once(res, 'drain'), once(res, 'close')]);
    }
  }
  if (!res.writableEnded) res.end();
}

/** 把请求体流式落盘，避免 512MB 库包先整块进内存。 */
async function receiveFile(req, dest, limit = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    let size = 0;
    let done = false;
    let ended = false;
    const cleanupReq = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('close', onReqClose);
      out.off('error', onOutError);
    };
    const fail = (err) => {
      if (done) return;
      done = true;
      cleanupReq();
      try {
        out.destroy();
      } catch {
        /* ignore */
      }
      fs.promises.rm(dest, { force: true }).catch(() => {});
      reject(err);
    };
    const onData = (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        const err = new Error('文件太大');
        err.code = 'FILE_TOO_LARGE';
        err.status = 413;
        fail(err);
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => {
          if (!done) req.resume();
        });
      }
    };
    const onEnd = () => {
      if (done) return;
      ended = true;
      out.end();
    };
    const onReqError = (err) => fail(err);
    const onAborted = () => fail(new Error('上传中断'));
    const onReqClose = () => {
      if (!done && !ended) fail(new Error('上传中断'));
    };
    const onOutError = (err) => fail(err);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onReqError);
    req.on('aborted', onAborted);
    req.on('close', onReqClose);
    out.on('error', onOutError);
    out.on('finish', () => {
      if (done) return;
      done = true;
      cleanupReq();
      resolve(size);
    });
  });
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
    };
    const fail = (err) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    };
    const onData = (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        const err = new Error('请求体过大');
        err.code = 'BODY_TOO_LARGE';
        err.status = 413;
        fail(err);
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('JSON 解析失败');
        err.code = 'BAD_JSON';
        err.status = 400;
        reject(err);
      }
    };
    const onError = (err) => fail(err);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try {
    rel = decodeURIComponent(rel);
    if (rel.includes('\0')) throw new Error('nul byte');
    if (rel.length > 1024) throw new Error('path too long');
    if (/(^|[\\/])\.\.([\\/]|$)/.test(rel)) {
      return json(res, 403, { ok: false, error: 'forbidden' });
    }
    rel = path.normalize(rel);
  } catch {
    return json(res, 400, { ok: false, error: 'bad path' });
  }
  const full = path.join(WEB, rel.replace(/^([/\\])+/, ''));
  // 不用裸 startsWith：兄弟目录 web2 也会命中 web 前缀。
  if (full !== WEB && !full.startsWith(WEB + path.sep)) {
    return json(res, 403, { ok: false, error: 'forbidden' });
  }

  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    // 有意取舍：stat 之后、建流之前文件被删，会先发 200 再以空 body 结束；
    // 这里不为此回绕去重新 stat（会把正常请求也拖慢）。
    const stream = fs.createReadStream(full);
    // try/catch 抓不到异步 emit：文件被删/被占用时流上的 error 必须自己接住。
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end();
    });
    stream.pipe(res);
  });
}

// ---------------------------------------------------------------- 路由

let apiReqSeq = 0;

/** /api/gaps 带筛选时 coverage 要扫 messages：放进只读 worker，不在主线程算。 */
// 默认最多 2 个并发 worker、排队 8 个、单请求 30 秒；env 仅用于本地回归测试。
const COVERAGE_MAX_ACTIVE = Math.max(1, Number(process.env.DANMU_COVERAGE_MAX_ACTIVE) || 2);
const COVERAGE_MAX_QUEUE = (() => {
  const raw = process.env.DANMU_COVERAGE_MAX_QUEUE;
  if (raw == null || raw === '') return 8;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 8;
})();
const COVERAGE_TIMEOUT_MS = Math.max(100, Number(process.env.DANMU_COVERAGE_TIMEOUT_MS) || 30 * 1000);
let coverageActive = 0;
const coverageQueue = [];

function coverageError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function finishCoverageJob(job, err, coverage) {
  if (job.settled) return;
  job.settled = true;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  const at = coverageQueue.indexOf(job);
  if (at !== -1) coverageQueue.splice(at, 1);
  if (job.worker) {
    const w = job.worker;
    try {
      w.terminate();
    } catch {
      /* ignore */
    }
  }
  pumpCoverageQueue();
  if (err) job.reject(err);
  else job.resolve(coverage);
}

function startCoverageJob(job) {
  let w;
  try {
    w = new Worker(path.join(__dirname, 'coverage-worker.js'), {
      workerData: { dbPath: store.path, rid: job.rid, from: job.from, to: job.to },
    });
  } catch (err) {
    finishCoverageJob(job, coverageError('unavailable', err.message || 'coverage worker 失败'));
    return;
  }
  coverageActive += 1;
  job.worker = w;
  job.startedAt = Date.now();
  console.log(
    `[缺口] coverage worker 启动 active=${coverageActive}/${COVERAGE_MAX_ACTIVE} queue=${coverageQueue.length}`
  );
  w.once('message', (msg) => {
    if (msg && msg.ok) finishCoverageJob(job, null, msg.coverage);
    else finishCoverageJob(job, coverageError('unavailable', (msg && msg.error) || 'coverage worker 失败'));
  });
  w.once('error', (err) => finishCoverageJob(job, coverageError('unavailable', err.message)));
  w.once('exit', (code) => {
    if (job.worker !== w) return;
    job.worker = null;
    // 超时只是不再等结果；同步 SQLite 查询的 worker 要等原生调用返回才真正退出。
    // 槽位在 exit 时才释放，保证活跃（含僵死）worker 不超过上限。
    coverageActive = Math.max(0, coverageActive - 1);
    console.log(
      `[缺口] coverage worker 结束 active=${coverageActive}/${COVERAGE_MAX_ACTIVE} queue=${coverageQueue.length} ms=${Date.now() - job.startedAt}`
    );
    if (!job.settled) finishCoverageJob(job, coverageError('unavailable', `coverage worker 提前退出（${code}）`));
    pumpCoverageQueue();
  });
}

function pumpCoverageQueue() {
  while (coverageActive < COVERAGE_MAX_ACTIVE && coverageQueue.length) {
    startCoverageJob(coverageQueue.shift());
  }
}

function coverageInWorker({ rid = 0, from = 0, to = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const mustQueue = coverageActive >= COVERAGE_MAX_ACTIVE;
    if (mustQueue && coverageQueue.length >= COVERAGE_MAX_QUEUE) {
      reject(coverageError('busy', 'coverage queue full'));
      return;
    }
    const job = {
      rid,
      from,
      to,
      resolve,
      reject,
      settled: false,
      worker: null,
      timer: null,
    };
    job.timer = setTimeout(() => {
      finishCoverageJob(job, coverageError('timeout', 'coverage worker timeout'));
    }, COVERAGE_TIMEOUT_MS);
    if (job.timer.unref) job.timer.unref();
    if (mustQueue) coverageQueue.push(job);
    else startCoverageJob(job);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname.replace(/^\/api/, '') || '/';
  const q = url.searchParams;
  const reqId = ++apiReqSeq;
  const reqPath = `${url.pathname}${url.search || ''}`;
  watchdog.note(reqPath);
  timing.noteRequest(reqId, p);

  // 轻量探活：启动器用它判断服务是否已经就绪（不碰库、不带统计）
  if (p === '/ping' && req.method === 'GET') {
    return json(res, 200, { ok: true, app: 'danmu-radar', uptimeSec: Math.round(process.uptime()) });
  }

  // 概览
  if (p === '/stats' && req.method === 'GET') {
    // stats() 已经算过 first/last/total；coverage 再扫一遍全表等于让缓存白做。
    const s = statsService.get();
    phase(PH.COVERAGE_BEGIN);
    const tCov = process.hrtime.bigint();
    const coverage = store.coverage({ known: s });
    const covMs = Number(process.hrtime.bigint() - tCov) / 1e6;
    phase(PH.COVERAGE_END);
    phase(PH.ROOMS_BEGIN);
    const tRooms = process.hrtime.bigint();
    const rooms = roomListFull();
    const roomsMs = Number(process.hrtime.bigint() - tRooms) / 1e6;
    phase(PH.ROOMS_END);
    console.log(`[统计] /api/stats coverage=${covMs.toFixed(1)}ms rooms=${roomsMs.toFixed(1)}ms`);
    watchdog.setStatsDone();
    return json(res, 200, {
      ok: true,
      ...s,
      coverage,
      runtime: runtimeInfo(),
      rooms,
    });
  }

  // 采集缺口：断线期间丢掉的时段。记下来是为了让画像扣分母，不是为了画虚线。
  if (p === '/gaps' && req.method === 'GET') {
    const rid = Number(q.get('rid')) || 0;
    const from = Number(q.get('from')) || 0;
    const to = Number(q.get('to')) || 0;
    // 无筛选且快照就绪时走 stats 快照，避免主线程全表 MIN/MAX/COUNT；
    // 冷启动快照未就绪（pending）时不能返回 0 的空态，改让只读 worker 现算。
    // 有筛选的 MIN/MAX/COUNT 条件各异，也交给 worker。worker 内 coverage 口径是 kind='chat'，
    // stats 快照口径是全表；当前 messages 只有 chat 行，数值一致，语义差异记在交接文档。
    const stats = statsService.get();
    let coverage;
    try {
      coverage =
        rid || from || to || !stats || stats.pending
          ? await coverageInWorker({ rid, from, to })
          : store.coverage({ known: stats });
    } catch (err) {
      const code = err && (err.code === 'busy' || err.code === 'timeout') ? err.code : 'unavailable';
      console.log(`[缺口] coverage 失败：${err && err.message ? err.message : err}`);
      return json(res, 503, { ok: false, code, error: COPY.GAPS[code] || COPY.GAPS.unavailable });
    }
    return json(res, 200, {
      ok: true,
      gaps: store.listGaps({ rid, from, to, limit: Number(q.get('limit')) || 50 }),
      total: store.gapTotal({ rid, from, to }),
      coverage,
    });
  }

  // 房间高频词：检索页搜索框下方的推荐位
  if (p === '/keywords' && req.method === 'GET') {
    const rid = Number(q.get('rid')) || 0;
    const hours = Math.min(Math.max(Number(q.get('hours')) || 2, 0.5), 720);
    const to = Date.now();
    const from = to - hours * 3600 * 1000;
    const t0 = Date.now();
    const r = analysis.keywords(store, {
      rid: rid || null,
      from,
      to,
      limit: Math.min(Math.max(Number(q.get('limit')) || 10, 1), 30),
    });
    return json(res, 200, { ...r, rid, hours, from, to, took: Date.now() - t0 });
  }

  // 时间线：某一天的分桶计数（默认每分钟一桶）
  if (p === '/timeline' && req.method === 'GET') {
    const rid = Number(q.get('rid')) || 0;
    const bucketMs = Math.min(Math.max(Number(q.get('bucketMs')) || 60000, 10000), 3600000);
    const { from, to, date } = dayRange(q.get('date'));
    const sparse = store.minuteSeries({ rid: rid || null, from, to, bucketMs });
    const n = Math.round((to - from) / bucketMs);
    const buckets = new Array(n).fill(0);
    let max = 0;
    let total = 0;
    for (const r of sparse) {
      if (r.b < 0 || r.b >= n) continue;
      buckets[r.b] = r.c;
      total += r.c;
      if (r.c > max) max = r.c;
    }
    return json(res, 200, { ok: true, date, from, to, bucketMs, total, max, buckets });
  }

  // 「AI 看点」：斗鱼只给最近一场、没有日期参数，所以历史靠自己落库。
  // 今天 → 先按 60 秒节流去斗鱼拉一次、写库；其它日期 → 只读库。
  if (p === '/highlights' && req.method === 'GET') {
    const rid = Number(q.get('rid')) || 0;
    if (!rid) return json(res, 400, { ok: false, error: '缺少 rid' });
    const { from, to, date } = dayRange(q.get('date'));
    const isToday = date === dayRange('').date;
    let live = false;
    let err = '';
    if (isToday) {
      const hit = hlCache.get(rid);
      if (!hit || Date.now() - hit.at >= 60000) {
        try {
          await pullHighlights(rid);
          live = true;
        } catch (e) {
          err = e.message;
        }
      }
    }
    const list = store.highlightsOfDay({ rid, from, to })
      .filter((x) => x.start >= from && x.start < to)
      .sort((a, b) => b.start - a.start);
    return json(res, 200, { ok: true, rid, date, live, error: err || undefined, count: list.length, list });
  }

  // 时间线框选：一段时间内出现过的说法，按重复次数降序
  if (p === '/timeline/top' && req.method === 'GET') {
    const rid = Number(q.get('rid')) || 0;
    const from = Number(q.get('from')) || 0;
    const to = Number(q.get('to')) || Date.now();
    if (!from || to <= from) return json(res, 400, { ok: false, error: '时间范围无效' });
    const t0 = Date.now();
    const rows = store.topPhrases({
      rid: rid || null,
      from,
      to,
      limit: Math.min(Math.max(Number(q.get('limit')) || 60, 1), 500),
      min: Math.max(Number(q.get('min')) || 2, 1),
    });
    return json(res, 200, {
      ok: true,
      from,
      to,
      took: Date.now() - t0,
      rows: rows.map((r) => ({ ...r, reason: `本段出现 ${r.n} 次` })),
    });
  }

  // 房间列表 / 添加
  if (p === '/rooms' && req.method === 'GET') {
    return json(res, 200, { ok: true, rooms: roomListFull(), saved: store.listRooms() });
  }

  if (p === '/rooms' && req.method === 'POST') {
    const body = await readBody(req);
    const inputs = body.inputs || (body.input ? [body.input] : []);
    if (!inputs.length) return json(res, 400, { ok: false, error: '请输入房间号' });

    const added = [];
    const failed = [];
    for (const input of inputs.slice(0, 10)) {
      try {
        const res = await collector.add(input, { persist: body.persist !== false });
        if (res) added.push(res.info || res);
      } catch (err) {
        failed.push({ input, error: err.message });
      }
    }
    return json(res, 200, { ok: added.length > 0, added, failed });
  }

  // /rooms/:rid 删除或停止
  const roomMatch = p.match(/^\/rooms\/(\d+)$/);
  if (roomMatch) {
    const rid = Number(roomMatch[1]);
    if (req.method === 'DELETE') {
      await finalizeRoomOnLeave(rid);
      collector.stop(rid);
      // forget=1 是真的删数据：只删 rooms 行会留下孤儿弹幕，
      // 然后被「仅历史」兜底重新显示出来（用户看到的就是「删了又回来」）。
      let removed = 0;
      if (q.get('forget') === '1') {
        removed = store.deleteRoomData(rid);
        store.removeVodImportsByRoom(rid);
      } else {
        store.removeRoom(rid);
      }
      statsService.dropRoom(rid);
      afterWrite({ userIndex: q.get('forget') === '1' });
      return json(res, 200, { ok: true, removed, rooms: roomListFull() });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (body.action === 'stop') {
        await finalizeRoomOnLeave(rid);
        collector.stop(rid);
        return json(res, 200, { ok: true, rooms: roomListFull() });
      }
      if (body.action === 'start') {
        const r = await collector.add(String(rid), { persist: false });
        return json(res, 200, { ok: true, room: r && r.info ? r.info : r, rooms: roomListFull() });
      }
    }
  }

  // 弹幕潮事件（按事件记账，不是按桶）
  if (p === '/floods' && req.method === 'GET') {
    const rows = store.listFloods({
      rid: q.get('rid') ? Number(q.get('rid')) : 0,
      from: q.get('from') ? Number(q.get('from')) : 0,
      to: q.get('to') ? Number(q.get('to')) : 0,
      topic: q.get('topic') || '',
      limit: q.get('limit') ? Number(q.get('limit')) : 30,
    });
    return json(res, 200, { ok: true, count: rows.length, rows });
  }

  // 首发查询：这句话在本房间最早是谁说的、被 +1 了多少次
  if (p === '/origin' && req.method === 'GET') {
    const txt = (q.get('txt') || q.get('stem') || '').trim();
    if (!txt) return json(res, 400, { ok: false, error: '缺少 phrases' });
    if (txt.length > 200) return json(res, 400, { ok: false, error: '内容太长（最多 200 字）' });
    const info = store.originOf(txt, {
      rid: q.get('rid') ? Number(q.get('rid')) : 0,
      by: q.get('by') === 'ntxt' ? 'ntxt' : 'stem',
    });
    if (!info) return json(res, 200, { ok: false, error: '本地没有这句话的记录' });
    return json(res, 200, { ok: true, ...info, note: COPY.NOTE.firstSeen });
  }

  // 这句话是谁在发：给检索列表里「×24 条」一个可核对的下钻
  if (p === '/senders' && req.method === 'GET') {
    const g = (q.get('stem') || q.get('txt') || '').trim();
    if (!g) return json(res, 400, { ok: false, error: '缺少 stem' });
    if (g.length > 200) return json(res, 400, { ok: false, error: '内容太长（最多 200 字）' });
    const rawLimit = q.get('limit') == null ? NaN : Number(q.get('limit'));
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 20;
    return json(res, 200, {
      ok: true,
      stem: g,
      senders: store.sendersOfStem(g, {
        rid: q.get('rid') ? Number(q.get('rid')) : 0,
        limit,
      }),
    });
  }

  // 前后缀折叠：desuwa / 喵 / 草… 这些口癖尾巴不该把同一句话拆成两种说法
  if (p === '/affixes' && req.method === 'GET') {
    return json(res, 200, { ok: true, presets: PRESETS, current: store.getAffixes() });
  }

  if (p === '/affixes' && req.method === 'POST') {
    const body = await readBody(req);
    const t0 = Date.now();
    let out;
    try {
      out = await store.applyAffixes(
        {
          prefixes: Array.isArray(body.prefixes) ? body.prefixes : [],
          suffixes: Array.isArray(body.suffixes) ? body.suffixes : [],
        },
        { onProgress: (x) => broadcast('affixprogress', x) }
      );
    } catch (err) {
      if (err.code === 'AFFIX_BUSY') return json(res, 409, { ok: false, error: err.message });
      throw err;
    }
    afterWrite({ userIndex: true, rooms: false });
    return json(res, 200, { ok: true, ...out, took: Date.now() - t0 });
  }

  // 排行榜：today=1 只看今天（本地零点起），否则看全部；两条榜共用一套时间口径
  if (p === '/board' && req.method === 'GET') {
    const rid = q.get('rid') ? Number(q.get('rid')) : 0;
    const limit = Math.min(Number(q.get('limit')) || 20, 100);
    // 三种口径：?date=YYYY-MM-DD 指定某天；?today=0 全部时间；缺省今天
    const dateArg = q.get('date');
    const allTime = !dateArg && q.get('today') === '0';
    const day = allTime ? null : dayRange(dateArg || '');
    const win = allTime
      ? { rid, from: null, to: null, limit }
      : { rid, from: day.from, to: dateArg ? day.to : Date.now(), limit };
    const fresh = q.get('fresh') === '1';
    return json(res, 200, {
      ok: true,
      date: day ? day.date : null,
      from: win.from,
      to: win.to,
      users: allTime && !rid ? await store.topSendersAsync(win) : store.topSenders(win),
      // 只有「全部时段 + 全部房间」走内存索引；标出发言数的截至时间，避免误以为是实时值。
      usersAsOf: allTime && !rid ? store.userIndexAsOf() || null : null,
      // 今天的榜本身很快，不缓存；全部/指定日期缓存 60 秒，刷新按钮用 fresh=1 绕过。
      phrases: store.topPlusOne({ ...win, cache: !day, fresh }),
    });
  }

  // 界面设置：窗口模式、关窗口是否停采集
  if (p === '/ui' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      ...getUISettings(),
      uiOpen: clients.size > 0,
      tray: trayAlive(),
      graceLeftSec: graceSince ? Math.max(0, Math.round((graceSince + getUISettings().graceSec * 1000 - Date.now()) / 1000)) : null,
    });
  }

  if (p === '/ui' && req.method === 'POST') {
    const body = await readBody(req);
    const before = getUISettings();
    const next = saveUISettings({
      windowMode: body.windowMode,
      stopOnWindowClose: body.stopOnWindowClose,
      graceSec: body.graceSec,
      closeAction: body.closeAction,
    });
    // 关窗口行为由 closeAction 决定：stop 时顺带把旧的开关同步过去
    if (body.closeAction) {
      next.stopOnWindowClose = next.closeAction === 'stop';
      store.metaSet('ui', JSON.stringify(next));
    }
    // 从「浏览器标签」切成「独立窗口」时，或者用户直接点了「现在开独立窗口」，立刻开一个
    let opened = false;
    if (body.open === true || body.openWindow === 'app' || (before.windowMode !== next.windowMode && next.windowMode === 'app')) {
      opened = await openAppWindow();
    } else if (body.openWindow === 'browser') {
      // 「现在开启浏览器窗口」：不管当前模式，直接用默认浏览器开一个标签页
      opened = await openBrowser({ noApp: true, force: true });
    }
    return json(res, 200, { ok: true, ...next, opened });
  }

  // 托盘图标点「打开界面」：优先把已经开着的窗口提到前台，没有才新开一个
  if (p === '/ui/activate' && req.method === 'POST') {
    const startedAt = Date.now();
    const reply = (how) => {
      console.log(`[界面] activate ${how} ${Date.now() - startedAt}ms`);
      return json(res, 200, { ok: true, how });
    };
    // 托盘「打开界面」必须按设置走：浏览器模式不要偷偷开独立窗口
    if (getUISettings().windowMode === 'browser') {
      const tab = await openBrowser({ noApp: true, force: true });
      return reply(tab ? 'browser' : 'none');
    }
    const pid = activeAppPid();
    if (pid) {
      const exists = await probeAppWindow(pid);
      if (exists && (await focusAppWindow(pid))) {
        await ensureTray();
        return reply('focused');
      }
      if (!exists) clearAppWindowState(pid);
    }
    // 没有独立窗口，但可能已经在浏览器标签里开着（标题含「弹幕雷达」）：把它叫出来就行，
    // 不要再启动一次浏览器——提权/普通权限混用时，再启动一次会弹 Windows 的「Edge 未响应」权限提示。
    if (await focusAnyWindow()) {
      await ensureTray();
      return reply('tab-focused');
    }
    if (await openAppWindow()) return reply('app');
    const tab = await openBrowser({ noApp: true, force: true });
    return reply(tab ? 'browser' : 'none');
  }

  // 退出：缩到托盘，或者停止采集（界面上的两选一）
  if (p === '/exit' && req.method === 'POST') {
    const body = await readBody(req);
    const action = body.action === 'stop' ? 'stop' : 'tray';
    const remember = body.remember !== false;
    if (remember) {
      const next = saveUISettings({ closeAction: action, stopOnWindowClose: action === 'stop' });
      store.metaSet('ui', JSON.stringify(next));
    }
    if (action === 'stop') {
      json(res, 200, { ok: true, action });
      setTimeout(() => shutdown('界面选择「停止采集」'), 200);
      return;
    }
    const hadAppWindow = !!appWindowChild;
    if (appWindowChild) {
      try {
        appWindowChild.kill();
      } catch {
        /* ignore */
      }
    }
    const tray = await ensureTray();
    // closedWindow 告诉前端：独立窗口已经被我们关掉了；false 说明用户是在浏览器标签里看的，
    // 那个标签页得他自己关（脚本没法保证 window.close() 生效）。
    return json(res, 200, { ok: true, action: 'tray', tray: tray !== 'failed' && tray !== 'disabled', closedWindow: hadAppWindow });
  }

  // 主动停止采集并退出（界面上的「停止并退出」按钮）
  if (p === '/shutdown' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.confirm !== true) return json(res, 400, { ok: false, error: '需要 confirm:true' });
    json(res, 200, { ok: true });
    setTimeout(() => shutdown('界面请求退出'), 200);
    return;
  }


  if (p === '/admin/floods' && req.method === 'POST') {
    const body = await readBody(req);
    // since=0 等于全量重建（1.6M 库约 4 分钟主线程冻结），必须显式 full=1 才允许。
    const wantsFull = body.since !== undefined && body.since !== null && Number(body.since) === 0;
    if (wantsFull && body.full !== 1) {
      return json(res, 400, { ok: false, error: '全量重建需要显式传 full=1' });
    }
    if (!beginMaintenance('admin-floods')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    try {
      const since = wantsFull
        ? 0
        : body.since !== undefined && body.since !== null && Number.isFinite(Number(body.since))
          ? Number(body.since)
          : Date.now() - 7 * 86400000;
      const r = await runFloodJob({
        rid: Number(body.rid) || 0,
        since,
        minUsers: Number(body.minUsers) || 3,
        minCount: Number(body.minCount) || 6,
      });
      console.log(`[维护] 重建弹幕潮：${r.events} 个事件 / ${r.candidates} 个候选桶`);
      return json(res, 200, { ok: true, ...r });
    } catch (err) {
      return json(res, err.code === 'FLOOD_BUSY' ? 409 : 500, { ok: false, error: err.message });
    } finally {
      endMaintenance();
    }
  }

  // 手动回填 topic / stem
  if (p === '/admin/backfill' && req.method === 'POST') {
    if (!beginMaintenance('admin-backfill')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    try {
      const r = await backfillDerived({ force: true, lockHeld: true });
      if (!r.ok) {
        return json(res, r.skipped === 'busy' ? 409 : 500, {
          ok: false,
          error: r.skipped === 'busy' ? '回填正在进行' : '回填失败',
        });
      }
      return json(res, 200, { ok: true, updated: r.total || 0 });
    } finally {
      endMaintenance();
    }
  }

  // 检索
  if (p === '/search' && req.method === 'GET') {
    const keyword = (q.get('q') || '').trim();
    if (!keyword) return json(res, 400, { ok: false, error: '缺少关键词' });
    if (keyword.length > 200) return json(res, 400, { ok: false, error: '关键词太长（最多 200 字）' });
    // 注意 Number(null) === 0：不带 limit 参数时不能当 0 处理，否则会被夹成 1 行。
    const rawLimit = q.get('limit') == null ? NaN : Number(q.get('limit'));
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 1000)) : 200;
    const result = await searchService.search({
      q: keyword,
      rid: q.get('rid') ? Number(q.get('rid')) : null,
      from: q.get('from') ? Number(q.get('from')) : null,
      to: q.get('to') ? Number(q.get('to')) : null,
      limit,
      synonym: q.get('synonym') !== '0',
      cooccur: q.get('cooccur') !== '0',
    });
    if (!result.ok) {
      const text =
        result.code === 'timeout'
          ? COPY.SEARCH.timeout
          : result.code === 'queueTimeout'
            ? COPY.SEARCH.queueTimeout
            : result.code === 'busy'
              ? COPY.SEARCH.busy
              : COPY.SEARCH.unavailable;
      return json(res, 503, { ok: false, error: text, code: result.code });
    }
    return json(res, 200, result.result);
  }

  // 导出检索结果（CSV，最多 5 万条）
  if (p === '/export/search' && req.method === 'GET') {
    const keyword = (q.get('q') || '').trim();
    if (!keyword) return json(res, 400, { ok: false, error: '缺少关键词' });
    if (keyword.length > 200) return json(res, 400, { ok: false, error: '关键词太长（最多 200 字）' });
    const exportTarget = await searchService.exportCsv({
      kind: 'search',
      q: keyword,
      rid: q.get('rid') ? Number(q.get('rid')) : null,
      from: q.get('from') ? Number(q.get('from')) : null,
      to: q.get('to') ? Number(q.get('to')) : null,
      synonym: q.get('synonym') !== '0',
    });
    if (!exportTarget.ok) {
      return json(res, 503, { ok: false, error: COPY.SEARCH.unavailable, code: exportTarget.code });
    }
    console.log(`[导出] 检索「${keyword}」→ ${exportTarget.result.count} 条`);
    return sendCsvText(res, `danmu-search-${stamp()}.csv`, exportTarget.result.csv);
  }

  // 导出某个用户的全部弹幕（CSV）
  const exportUser = p.match(/^\/export\/user\/(.+)$/);
  if (exportUser && req.method === 'GET') {
    const uid = decodeURIComponent(exportUser[1]).trim();
    if (!uid || uid.length > 128) return json(res, 400, { ok: false, error: 'UID 不合法' });
    const exported = await searchService.exportCsv({ kind: 'user', uid });
    if (!exported.ok) {
      return json(res, 503, { ok: false, error: COPY.SEARCH.unavailable, code: exported.code });
    }
    if (!exported.result.count) return json(res, 404, { ok: false, error: '本地没有该用户的弹幕' });
    console.log(`[导出] 用户 ${uid} → ${exported.result.count} 条`);
    return sendCsvText(
      res,
      `danmu-user-${String(uid).replace(/[^\w-]/g, '_')}-${stamp()}.csv`,
      exported.result.csv
    );
  }

  // 用户
  if (p === '/users' && req.method === 'GET') {
    const kw = (q.get('q') || '').trim();
    if (kw.length > 100) return json(res, 400, { ok: false, error: '查询太长（最多 100 字）' });
    const rawLimit = q.get('limit');
    const asked = rawLimit == null || rawLimit === '' ? NaN : Number(rawLimit);
    // limit=0 表示返回全部匹配（只在有关键词时生效；空查询仍只给默认 15 个）
    let lim = Number.isFinite(asked) ? Math.trunc(asked) : 15;
    if (lim < 0) lim = 15;
    if (lim === 0 && !kw) lim = 15;
    if (lim > 1000) lim = 1000;
    return json(res, 200, { ok: true, users: await store.findUsersAsync(kw, lim) });
  }

  const userMatch = p.match(/^\/users\/([^/]+)$/);
  if (userMatch && req.method === 'GET') {
    const uid = decodeURIComponent(userMatch[1]).trim();
    if (!uid || uid.length > 128) return json(res, 400, { ok: false, error: 'UID 不合法' });
    const result = analysis.profileCached(store, uid, { fresh: q.get('fresh') === '1' });
    if (result.ok) Object.assign(result, store.followState(uid));
    return json(res, result.ok ? 200 : 404, result);
  }

  // 某个用户的全部弹幕（分页，按时间倒序，不聚合不去重）
  const userMsgMatch = p.match(/^\/users\/(.+)\/messages$/);
  if (userMsgMatch && req.method === 'GET') {
    const uid = decodeURIComponent(userMsgMatch[1]);
    const limit = Math.min(Number(q.get('limit')) || 200, 1000);
    const out = store.userMessagesPage(uid, {
      beforeId: Number(q.get('before')) || 0,
      limit,
      rid: Number(q.get('rid')) || 0,
      q: q.get('q') || '',
    });
    const totals = store.userTotals(uid);
    const kw = (q.get('q') || '').trim();
    return json(res, 200, {
      ok: true,
      uid,
      q: kw,
      // total 是「当前查询匹配多少条」，totalAll 是这个用户一共说过多少条
      total: kw ? store.userMessagesCount(uid, { rid: Number(q.get('rid')) || 0, q: kw }) : totals.total,
      totalAll: totals.total,
      rows: out.rows,
      nextBefore: out.nextBefore,
      hasMore: out.rows.length === limit,
    });
  }

  // ---------------- 界面偏好（跨窗口一致） ----------------
  if (p === '/prefs' && req.method === 'GET') {
    return json(res, 200, { ok: true, prefs: readPrefs() });
  }

  if (p === '/prefs' && req.method === 'POST') {
    const body = await readBody(req);
    writePrefs(body && body.prefs);
    broadcast('prefs', {});
    return json(res, 200, { ok: true });
  }

  // ---------------- 关注 ----------------
  if (p === '/follows' && req.method === 'GET') {
    return json(res, 200, { ok: true, items: store.listFollows() });
  }

  if (p === '/follows' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const out = store.addFollow({ uid: body.uid, nn: body.nn || '', note: body.note || '' });
      // 别的窗口（浏览器标签 / 独立窗口）也要立刻看到
      broadcast('follows', { uid: String(body.uid) });
      return json(res, 200, { ok: true, ...out });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (p.startsWith('/follows/') && req.method === 'POST') {
    // /follows/:uid/special {"special":true|false}
    const rest = p.slice('/follows/'.length);
    const uid = decodeURIComponent(rest.replace(/\/special$/, ''));
    if (!/\/special$/.test(rest)) return json(res, 404, { ok: false, error: '未知操作' });
    const body = await readBody(req);
    const ok = store.setFollowSpecial(uid, body.special !== false);
    if (ok) broadcast('follows', { uid });
    return json(res, 200, { ok: true, ...store.followState(uid) });
  }

  if (p.startsWith('/follows/') && req.method === 'DELETE') {
    const uid = decodeURIComponent(p.slice('/follows/'.length));
    const removed = store.removeFollow(uid);
    if (removed) broadcast('follows', { uid });
    return json(res, 200, { ok: true, removed });
  }

  // 最近消息
  if (p === '/messages' && req.method === 'GET') {
    const rid = q.get('rid') ? Number(q.get('rid')) : null;
    const limit = Math.min(Number(q.get('limit')) || 100, 500);
    const rows = rid
      ? store.recentMessages(rid, limit)
      : store.recentMessages(null, limit);
    return json(res, 200, { ok: true, rows });
  }

  // ---------------- 按日期清理 ----------------
  // 预览只读，不拿维护锁；真正删除前重新计数并核对 token，避免预览后数据变了。
  if (p === '/prune/preview' && req.method === 'GET') {
    try {
      const r = pruneRangeFromQuery(q);
      const pv = store.previewRange({ from: r.from, to: r.to, rid: r.rid });
      // 删到当前时刻（或今天）才需要重建尾部弹幕潮；历史中间段只删重叠事件。
      const floodMode = r.to >= Date.now() - 3600000 ? 'tail' : 'overlap';
      const token = pruneToken({
        from: r.from,
        to: r.to,
        fromDay: r.fromDay,
        toDay: r.toDay,
        rid: r.rid,
        total: pv.total,
        maxId: pv.maxId,
        floodMode,
        toCapped: r.toCapped,
      });
      return json(res, 200, {
        ok: true,
        ...pv,
        fromDay: r.fromDay,
        toDay: r.toDay,
        to: r.to,
        toCapped: r.toCapped,
        token,
        backupSuggested: pv.total > 50000,
        floodMode,
      });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (p === '/prune/cancel' && req.method === 'POST') {
    if (!pruneJob) return json(res, 200, { ok: true, cancelled: false, message: '没有正在执行的清理' });
    pruneJob.cancelled = true;
    return json(res, 200, { ok: true, cancelled: true });
  }

  if (p === '/prune/status' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      busy: Boolean(maintenanceBusy),
      maintenance: maintenanceBusy ? { ...maintenanceBusy } : null,
      prune: pruneJob
        ? {
            running: true,
            cancelled: pruneJob.cancelled,
            fromDay: pruneJob.fromDay,
            toDay: pruneJob.toDay,
            rid: pruneJob.rid,
            removed: pruneJob.removed,
            total: pruneJob.total,
            phase: pruneJob.phase,
          }
        : null,
    });
  }

  if (p === '/prune/range' && req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
    const entry = prunePreviews.get(String(body.token || ''));
    if (!entry) return json(res, 400, { ok: false, error: '预览已失效，请重新预览' });
    if (Date.now() - Number(entry.at || 0) > 10 * 60 * 1000) {
      prunePreviews.delete(String(body.token || ''));
      return json(res, 400, { ok: false, error: '预览已超过 10 分钟，请重新预览' });
    }
    const matchDay = (v, day, ms) =>
      v == null ||
      String(v) === String(day) ||
      (Number.isFinite(Number(v)) && Number(v) === Number(ms));
    if (
      !matchDay(body.from !== undefined ? body.from : body.fromDay, entry.fromDay, entry.from) ||
      !matchDay(body.to !== undefined ? body.to : body.toDay, entry.toDay, entry.to) ||
      (body.rid !== undefined && body.rid !== null && (Number(body.rid) || 0) !== (Number(entry.rid) || 0))
    ) {
      return json(res, 409, { ok: false, error: '提交的区间与预览不一致，请重新预览' });
    }
    // 以 token 里的区间为准：预览时已经把「今天」封顶到点击时刻，
    // 执行时重新解析日期会又变成未来 23:59:59，导致 token 永远对不上。
    const r = {
      from: Number(entry.from),
      to: Number(entry.to),
      fromDay: entry.fromDay,
      toDay: entry.toDay,
      rid: Number(entry.rid) || 0,
      toCapped: Boolean(entry.toCapped),
    };
    const pv = store.previewRange(r);
    if (entry.total !== pv.total || entry.maxId !== pv.maxId) {
      return json(res, 409, {
        ok: false,
        error: '数据在预览后发生变化，请重新预览再确认',
        preview: {
          ...pv,
          fromDay: r.fromDay,
          toDay: r.toDay,
          to: r.to,
          toCapped: r.toCapped,
          token: pruneToken({
            ...r,
            total: pv.total,
            maxId: pv.maxId,
            floodMode: entry.floodMode || 'overlap',
          }),
        },
      });
    }
    if (!beginMaintenance('prune-range')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    prunePreviews.delete(String(body.token || ''));
    const job = {
      cancelled: false,
      fromDay: r.fromDay,
      toDay: r.toDay,
      rid: r.rid,
      removed: 0,
      total: pv.total,
      phase: 'starting',
    };
    pruneJob = job;
    const startedAt = Date.now();
    try {
      const backupWanted = body.backup === true || (body.backup !== false && pv.total > 50000);
      let backup = null;
      if (backupWanted) {
        job.phase = 'backup';
        broadcast('pruneprogress', {
          phase: 'backup',
          done: 0,
          total: pv.total,
          fromDay: r.fromDay,
          toDay: r.toDay,
          rid: r.rid,
        });
        store.metaSet('last_maintenance', 'pre-prune-backup');
        backup = await backupBeforePrune();
        broadcast('pruneprogress', { phase: 'backup-done', bytes: backup.bytes, path: backup.path });
      }
      job.phase = 'deleting';
      const out = await store.pruneRange({
        from: r.from,
        to: r.to,
        rid: r.rid,
        removeDupes: body.removeDupes !== false,
        removeHighlights: body.removeHighlights === true,
        floodMode: entry.floodMode === 'tail' ? 'tail' : 'overlap',
        shouldStop: () => job.cancelled,
        onProgress: (x) => {
          job.phase = x.phase;
          if (x.done != null) job.removed = x.done;
          broadcast('pruneprogress', {
            ...x,
            fromDay: r.fromDay,
            toDay: r.toDay,
            rid: r.rid,
          });
        },
      });
      if (out.removed > 0 || out.dupesRemoved > 0 || out.highlightsRemoved > 0) {
        store.metaSet('last_manual_prune_at', String(Date.now()));
        afterWrite({ userIndex: true });
      }
      const ms = Date.now() - startedAt;
      console.log(
        `[清理] ${r.fromDay}..${r.toDay}${r.rid ? ' rid=' + r.rid : ''} 删除 ${out.removed} 条` +
          `${out.dupesRemoved ? ` / dupes ${out.dupesRemoved}` : ''}` +
          `${out.highlightsRemoved ? ` / 看点 ${out.highlightsRemoved}` : ''}` +
          `${out.stopped ? '（已取消）' : ''} ${ms}ms`
      );
      return json(res, 200, {
        ok: true,
        ...out,
        backup,
        fromDay: r.fromDay,
        toDay: r.toDay,
        rid: r.rid,
        ms,
      });
    } catch (err) {
      console.warn(`[清理] 区间清理失败：${err.message}`);
      broadcast('pruneprogress', { phase: 'error', message: err.message });
      return json(res, 500, { ok: false, error: err.message });
    } finally {
      pruneJob = null;
      endMaintenance();
    }
  }

  // 设置 / 维护。retentionDays = 0 表示永久保留（不再自动清理）。
  if (p === '/maintenance' && req.method === 'POST') {
    const body = await readBody(req);
    const raw = body.retentionDays;
    const days = raw === 0 || raw === '0' ? 0 : Number(raw) > 0 ? Number(raw) : NaN;
    if (!Number.isFinite(days)) return json(res, 400, { ok: false, error: 'retentionDays 需要是 0 或正整数' });
    if (!beginMaintenance('maintenance')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    try {
      store.metaSet('retentionDays', String(days));
      RETENTION_DAYS = days;
      const removed = days > 0 ? await store.prune(days) : 0;
      if (removed > 0) afterWrite({ userIndex: true });
      if (days === 0) console.log('[维护] 已改为永久保留，不再自动清理');
      return json(res, 200, { ok: true, removed, retentionDays: days });
    } finally {
      endMaintenance();
    }
  }

  if (p === '/lexicon' && req.method === 'GET') {
    return json(res, 200, { ok: true, groups: lexicon.GROUPS, ad: lexicon.AD_WORDS, aggressive: lexicon.AGGRESSIVE_WORDS });
  }

  // ---------------- 收藏 ----------------

  if (p === '/favorites' && req.method === 'GET') {
    const rid = Number(q.get('rid')) || 0;
    return json(res, 200, { ok: true, items: store.listFavorites({ rid }) });
  }

  if (p === '/favorites' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const stem = body.stem || body.txt;
      // 从排行榜/时间线收藏时可能没有具体房间（选的是「全部房间」），
      // 这时按这句说法在库里的主要来源房间落库，跟检索页收藏的行为保持一致。
      let rid = Number(body.rid) || 0;
      if (!rid && stem) rid = store.roomOfStem(stem) || 0;
      const out = store.addFavorite({
        rid,
        stem,
        txt: body.txt,
        roomName: body.roomName || '',
        uid: body.uid || '',
        nn: body.nn || '',
        cst: body.cst || 0,
        note: body.note || '',
      });
      broadcast('favorites', { id: out.id || 0 });
      // rid 可能被 roomOfStem 补成了真实房间，回给前端用来对齐星标的 key
      return json(res, 200, { ok: true, rid, ...out });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (p.startsWith('/favorites/') && req.method === 'DELETE') {
    const id = Number(p.slice('/favorites/'.length));
    const removed = store.removeFavorite(id);
    if (removed) broadcast('favorites', { id });
    return json(res, 200, { ok: true, removed });
  }

  // ---------------- 库包分发 ----------------

  // 导出：直接下载一个 .db 库包（默认匿名）
  if (p === '/library/export' && req.method === 'GET') {
    if (!beginMaintenance('library-export')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    const anon = q.get('anon') !== '0';
    let out;
    try {
      out = await library.exportLibrary(store, {
        rid: Number(q.get('rid')) || 0,
        from: Number(q.get('from')) || 0,
        to: Number(q.get('to')) || 0,
        anon,
        name: q.get('name') || '',
      });
    } finally {
      endMaintenance();
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const suffix = anon ? 'anon' : 'full';
    res.writeHead(200, {
      'content-type': 'application/vnd.sqlite3',
      'content-disposition': `attachment; filename="danmu-lib-${stamp}-${suffix}.db"`,
      'content-length': out.bytes,
      'x-lib-rows': String(out.rows),
      'x-lib-anon': anon ? '1' : '0',
    });
    const stream = fs.createReadStream(out.file);
    stream.pipe(res);
    stream.on('close', () => fs.rm(out.file, { force: true }, () => {}));
    stream.on('error', () => {
      fs.rm(out.file, { force: true }, () => {});
      if (!res.headersSent) json(res, 500, { ok: false, error: '导出失败' });
    });
    return;
  }

  // 导入：请求体就是库包文件本身（不搞 multipart，零依赖）
  if (p === '/library/import' && req.method === 'POST') {
    const tmp = path.join(os.tmpdir(), `danmu-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
    if (!beginMaintenance('library-import')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    let releaseLock = true;
    let lockReleased = false;
    const releaseMaintenance = () => {
      if (!lockReleased) {
        lockReleased = true;
        endMaintenance();
      }
    };
    let size = 0;
    try {
      size = await receiveFile(req, tmp, UPLOAD_LIMIT);
    } catch (err) {
      releaseMaintenance();
      fs.rm(tmp, { force: true }, () => {});
      const status = err.code === 'FILE_TOO_LARGE' || err.message === '文件太大' ? 413 : 400;
      return json(
        res,
        status,
        { ok: false, error: err.message },
        status === 413 ? { Connection: 'close' } : undefined
      );
    }
    if (!size) {
      releaseMaintenance();
      fs.rm(tmp, { force: true }, () => {});
      return json(res, 400, { ok: false, error: '没有收到文件' });
    }
    try {
      const out = await library.importLibrary(store, tmp, {
        onProgress: (x) => broadcast('libprogress', x),
        // 导入响应先返回；弹幕潮在后台从导入起始时间重算，避免请求线程一直等全表扫。
        deferTopics: true,
        deferFloods: true,
      });
      afterWrite({ userIndex: true });
      json(res, 200, { ok: true, ...out });
      if (out.floodPending) {
        releaseLock = false;
        setTimeout(() => {
          (async () => {
            let topicsDone = 0;
            if (out.topicsPending) {
              broadcast('libprogress', { phase: 'recompute', step: 'topics' });
              const t = await backfillDerived({ pending: true, lockHeld: true });
              if (!t.ok) throw new Error(`回填词条分类未完成：${t.skipped || t.detail || 'unknown'}`);
              topicsDone = t.total || 0;
              afterWrite({ userIndex: true });
              broadcast('libprogress', { phase: 'recompute', step: 'topics', done: topicsDone });
            }
            broadcast('libprogress', { phase: 'recompute', step: 'floods' });
            // 没有新入库行就没有弹幕潮变化；有新增行时 from=0 表示全量，走 worker 不算阻塞。
            if (!out.inserted) {
              broadcast('libprogress', {
                phase: 'done',
                inserted: out.inserted,
                dupes: out.dupes,
                topics: topicsDone,
                floods: 0,
              });
              return;
            }
            const f = await runFloodJob({ since: out.from || 0 });
            broadcast('libprogress', {
              phase: 'done',
              inserted: out.inserted,
              dupes: out.dupes,
              rooms: out.rooms,
              topics: topicsDone,
              floods: f.events,
              floodPending: false,
            });
          })()
            .catch((err) => {
            console.warn(`[库包] 后台重算弹幕潮失败：${err.message}`);
            broadcast('libprogress', { phase: 'error', message: err.message });
          })
            .finally(() => {
            releaseMaintenance();
          });
        }, 100).unref?.();
      }
      return;
    } catch (err) {
      releaseMaintenance();
      throw err;
    } finally {
      fs.rm(tmp, { force: true }, () => {});
      if (releaseLock) releaseMaintenance();
    }
  }



  if (p === '/vod' && req.method === 'GET') {
    return json(res, 200, { ok: true, imports: store.listVodImports() });
  }

  // 只查元信息：条数、时长，不下载
  if (p === '/vod/preview' && req.method === 'GET') {
    const showId = vod.parseShowId(q.get('input') || '');
    if (!showId) return json(res, 400, { ok: false, error: '没认出录播 ID' });
    if (!beginMaintenance('vod-preview')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    try {
      let meta;
      try {
        meta = await vod.fetchMeta(showId);
      } catch (err) {
        return json(res, 502, { ok: false, error: err.message });
      }
      const cnt = await vod.fetchCount(showId);
      const done = store.getVodImport(showId);
      return json(res, 200, { ok: true, ...meta, count: cnt.ok ? cnt.count : null, error: cnt.ok ? null : cnt.msg, done });
    } finally {
      endMaintenance();
    }
  }

  if (p === '/import/vod' && req.method === 'POST') {
    const body = await readBody(req);
    const input = body.input || '';
    if (!input) return json(res, 400, { ok: false, error: '请粘贴录播链接或 ID' });
    if (!beginMaintenance('vod-import')) {
      return json(res, 409, { ok: false, error: maintenanceError() });
    }
    try {
      const result = await vod.importVod(store, input, {
        force: !!body.force,
        onProgress: (x) => broadcast('vodprogress', x),
      });
      if (result.ok) afterWrite({ userIndex: true, rooms: true });
      return json(res, result.ok ? 200 : 400, result);
    } finally {
      endMaintenance();
    }
  }

  const vodMatch = p.match(/^\/vod\/([A-Za-z0-9]+)$/);
  if (vodMatch && req.method === 'DELETE') {
    const removed = store.deleteVod(vodMatch[1]);
    if (removed) afterWrite({ userIndex: true });
    return json(res, 200, { ok: true, removed });
  }

  return json(res, 404, { ok: false, error: `未知接口 ${p}` });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    const base = new URL(`http://${req.headers.host || `localhost:${PORT}`}`);
    if (!hostnameAllowed(base.hostname)) {
      json(res, 403, { ok: false, error: 'host not allowed' });
      return;
    }
    url = new URL(req.url, base);
  } catch {
    json(res, 400, { ok: false, error: 'bad request' });
    return;
  }
  watchdog.note(req.url);
  const reqT0 = Date.now();
  const reqPath = url.pathname;
  const track =
    reqPath.startsWith('/api/') && reqPath !== '/api/stream' ? trackStart(reqPath) : 0;
  res.on('close', () => {
    if (track) trackEnd(track);
    const ms = Date.now() - reqT0;
    if (ms > 500 && reqPath.startsWith('/api/')) rawLog(`[慢请求] ${reqPath} ${ms}ms`);
  });

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  if (reqPath.startsWith('/api/')) {
    const guard = checkRequestOrigin(req);
    if (!guard.ok) {
      json(res, guard.status, { ok: false, error: guard.error });
      return;
    }
  }

  // SSE
  if (url.pathname === '/api/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    clients.add(res);
    sseWrite(res, ': connected\n\n');
    uiAttached = true;
    graceSince = 0;
    sseSend(res, 'hello', { rooms: roomListFull(), stats: statsService.get() });
    const ping = setInterval(() => {
      sseWrite(res, ': ping\n\n');
    }, 25000);
    // 用 res 的 close：req 的 close 在 keep-alive 连接上不一定触发，会让 clients 永远留着一条
    res.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (err) {
      console.error('[API]', err);
      if (!res.headersSent) {
        const status = Number.isInteger(err && err.status) ? err.status : err && err.code === 'FILE_TOO_LARGE' ? 413 : 500;
        json(
          res,
          status,
          { ok: false, error: err.message },
          status >= 400 && status < 500 ? { Connection: 'close' } : undefined
        );
      }
      else res.end();
    }
    return;
  }

  // 共享文案字典：Node 和浏览器用同一份，保证 lint 检查的和页面显示的是同一个东西
  if (url.pathname === '/copy.js') {
    try {
      const stream = fs.createReadStream(path.join(ROOT, 'shared', 'copy.js'));
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end();
      });
      // 等 open 成功再写 200：createReadStream 的失败是异步 emit 的，
      // 先 writeHead 会把「文件不存在」伪装成 200 + 空 body。
      stream.once('open', () => {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
        stream.pipe(res);
      });
      return;
    } catch {
      return json(res, 500, { ok: false, error: 'copy.js missing' });
    }
  }

  serveStatic(req, res, url.pathname);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // 双击 start.bat 第二次的时候最常见：端口被占说明已经开着一个了。
    // 这时候报错退出对用户没有帮助——直接把浏览器指到已有实例上。
    console.log('');
    console.log(`  [!] 端口 ${PORT} 已被占用，说明程序已经在运行了。`);
    console.log(`  ▶ 直接打开 http://${HOST}:${PORT}`);
    console.log('');
    if (process.env.DANMU_OPEN === '1') openBrowser();
    setTimeout(() => process.exit(0), 800);
    return;
  }
  throw err;
});

server.on('clientError', (err, socket) => {
  if (socket.writable && !socket.destroyed) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  } else {
    socket.destroy();
  }
});

/** 上次异常退出留下的库包临时文件：启动时清掉超过 6 小时的。 */
function cleanupStaleImportTemps() {
  let names = [];
  try {
    names = fs.readdirSync(os.tmpdir());
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith('danmu-import-') || !name.endsWith('.db')) continue;
    const full = path.join(os.tmpdir(), name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && now - st.mtimeMs > 6 * 3600 * 1000) fs.rmSync(full, { force: true });
    } catch {}
  }
}
cleanupStaleImportTemps();

/**
 * 打开系统默认浏览器。
 * Windows 上「双击 bat → 自动开页面」这条路有三个坑，所以按顺序退：
 *   1) cmd /c start "" url —— 常规做法，但有的机器上 start 会把 url 当窗口标题；
 *   2) rundll32 url.dll,FileProtocolHandler url —— 直接走协议处理器，不经过 cmd；
 *   3) explorer.exe url —— 最后一招，explorer 会交给默认浏览器。
 * 全部失败也不影响服务，只是要手动点控制台里打印的地址。
 */
/**
 * 能开「独立窗口」的浏览器，按顺序：Edge 在前，Chrome 兜底。
 *
 * 用户要求 Edge 优先（机器上平时用的就是 Edge，不想无端换浏览器）。
 * 风险是：Windows 上只要有个「以管理员身份运行」的 Edge，普通权限再启动 Edge
 * 就可能弹「现有实例正在以提升的权限运行」的权限框，或者留下一个标题停在
 * `127.0.0.1_/`、页面永远不加载的白页。那个高权限实例既提不到前台
 * （SetForegroundWindow 被跨权限挡住），也杀不掉（taskkill 拒绝访问）。
 * 所以这里不假设 Edge 一定行：调用方会等「真有界面连上 SSE」，连不上就关掉
 * 换下一个候选 —— Chrome 就是那个兜底。
 */
function browserCandidates() {
  const bases = [
    process.env['ProgramFiles(x86)'],
    process.env.ProgramFiles,
    process.env.LOCALAPPDATA,
    'C:\\Program Files (x86)',
    'C:\\Program Files',
  ];
  const names = [
    'Microsoft\\Edge\\Application\\msedge.exe',
    'Google\\Chrome\\Application\\chrome.exe',
  ];
  const out = [];
  const seen = new Set();
  for (const n of names) {
    for (const b of bases) {
      if (!b) continue;
      const p = path.join(b, n);
      try {
        if (fs.existsSync(p) && !seen.has(p.toLowerCase())) {
          seen.add(p.toLowerCase());
          out.push(p);
        }
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

/** 浏览器类型：两家共用一份配置目录会互相踩，必须分开 */
function browserName(exe) {
  return /chrome\.exe$/i.test(exe) ? 'chrome' : 'edge';
}

/** 每种浏览器一份专属配置目录 */
function profileFor(exe) {
  // 配置目录必须放在程序目录之外：放在 data\ 里时，服务拉起的 --app 窗口会白屏/退化成标签页
  // （node 自身也必须从 %LOCALAPPDATA% 启动，同一条规律，A/B/C 三组对照实测）。
  return path.join(process.env.LOCALAPPDATA || ROOT, 'DanmuRadar', browserName(exe) === 'chrome' ? 'chrome-profile' : 'win-profile');
}

// ---------------------------------------------------------------- 系统托盘
// 关窗口选「缩到系统托盘」时，用 PowerShell 的 NotifyIcon 留在任务栏右下角。
// 只用 Windows 自带的 WinForms，不装任何依赖。
let trayChild = null;
// 托盘只该有一个。启动脚本要几百毫秒才写完 pid 文件，这期间别的调用点再进来
// 就会看到「还没起」，于是又拉一个——屏幕上就出现两个图标。这里自己记一笔。
let trayStartedAt = 0;
let trayStarting = false; // kill+spawn 的异步窗口，防止并发 ensureTray 双开

function trayPidFile() {
  return path.join(ROOT, 'data', 'tray.pid');
}

function trayAlive() {
  try {
    const pid = Number(String(fs.readFileSync(trayPidFile(), 'utf8')).trim());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 只能异步：execFileSync 会阻塞主线程等 PowerShell 退出（实测 8 秒，正是「双击没反应」的来源）。
function killTrayProcesses() {
  if (process.platform !== 'win32') return Promise.resolve(0);
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process');
    execFile(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*tray.ps1*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ],
      { timeout: 8000, windowsHide: true },
      () => resolve(1)
    );
  });
}

async function ensureTray() {
  // 返回 'already-alive' | 'starting' | 'spawned' | 'failed' | 'disabled'。
  // 调用方只有拿到 'spawned' 才能说「已重新拉起」，否则会把「本来还活着」误报成重启。
  phase(PH.TRAY_BEGIN);
  try {
    return await ensureTrayInner();
  } finally {
    phase(PH.TRAY_END);
  }
}

async function ensureTrayInner() {
  if (NO_TRAY) {
    if (!noTrayLogged) {
      noTrayLogged = true;
      console.log('[托盘] DANMU_NO_TRAY=1，跳过托盘（临时实例不碰 live 托盘）');
    }
    return 'disabled';
  }
  if (trayAlive()) return 'already-alive';
  // 刚拉过、pid 文件还没落盘的这段时间，直接当作已启动，避免重复拉
  if (trayStarting) return 'starting';
  if (trayChild && !trayChild.killed) return 'starting';
  if (trayStartedAt && Date.now() - trayStartedAt < 10000) return 'starting';
  // 走到这儿说明 pid 文件不可信（上次的服务被杀、托盘还在）。
  // 先把残留的托盘进程清干净再拉一个新的，否则会并排出现两个图标。
  // kill 是异步的：先把 trayStarting 同步置位，避免第二个调用在 kill 窗口里又走一遍。
  trayStarting = true;
  try {
    await killTrayProcesses();
    if (trayAlive()) return 'already-alive';
    return spawnTrayProcess() ? 'spawned' : 'failed';
  } finally {
    trayStarting = false;
  }
}

function spawnTrayProcess() {
  if (process.platform !== 'win32') {
    console.log('[托盘] 目前只在 Windows 上支持缩到托盘');
    return false;
  }
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!fs.existsSync(ps)) {
    console.log('[托盘] 找不到 powershell.exe，无法缩到托盘');
    return false;
  }
  try {
    const { spawn } = require('node:child_process');
    const p = spawn(
      ps,
      [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden',
        '-File', path.join(ROOT, 'tools', 'tray.ps1'),
        '-Port', String(PORT),
        '-Url', `http://${HOST}:${PORT}/`,
      ],
      // 不能用 detached: DETACHED_PROCESS 下 PowerShell 5.1 会立刻退出（实测 exit 0、脚本一行没跑）
      { detached: false, stdio: 'ignore', windowsHide: true }
    );
    p.on('error', (err) => {
      trayStartedAt = 0;
      console.log(`[托盘] 启动失败：${err.code || err.message}`);
    });
    // 托盘进程自己退出（脚本判定服务器没了、被杀、系统休眠）时必须清掉记录，
    // 否则 ensureTray() 会一直以为「还活着」，从此再也不拉起——图标就这么消失了。
    p.on('exit', (code, signal) => {
      console.log(`[托盘] 托盘进程退出 pid=${p.pid} code=${code == null ? 'null' : code} signal=${signal || 'none'}`);
      if (trayChild === p) {
        trayChild = null;
        trayStartedAt = 0;
      }
    });
    p.unref();
    trayChild = p;
    trayStartedAt = Date.now();
    console.log(`[托盘] 已拉起新托盘进程 pid=${p.pid}`);
    console.log('[托盘] 托盘图标已就绪（双击回到界面，右键可退出）');
    return true;
  } catch (err) {
    console.log(`[托盘] 启动失败：${err.message}`);
    return false;
  }
}

function stopTray() {
  try {
    const pid = Number(String(fs.readFileSync(trayPidFile(), 'utf8')).trim());
    if (pid) {
      try {
        process.kill(pid);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(trayPidFile());
  } catch {
    /* ignore */
  }
  trayChild = null;
}

/**
 * 独立窗口的 pid 记录。
 * Edge / Chrome 对同一个 --user-data-dir 只允许一个实例：已经有一个窗口在跑时再 spawn，
 * 新进程会把参数转交给旧进程、自己立刻退出，屏幕上多出一个停在 127.0.0.1/ 的白页。
 * 所以这里记下 pid，开新窗口之前先把旧的关掉。
 */
function appWindowPidFile() {
  return path.join(ROOT, 'data', 'app-window.pid');
}

/** 窗口的完整记录：pid + 哪个浏览器 + 用的哪份配置目录（清理残留进程要按目录找） */
function appWindowStateFile() {
  return path.join(ROOT, 'data', 'app-window.json');
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 读窗口记录；旧版本只写了 pid 文件，也认 */
function readAppWindowState() {
  let st = {};
  try {
    st = JSON.parse(fs.readFileSync(appWindowStateFile(), 'utf8')) || {};
  } catch {
    /* 旧版本 */
  }
  let pid = Number(st.pid) || 0;
  if (!pid) {
    try {
      pid = Number(fs.readFileSync(appWindowPidFile(), 'utf8').trim()) || 0;
    } catch {
      pid = 0;
    }
  }
  return { pid, exe: st.exe || '', profile: st.profile || '' };
}

function writeAppWindowState(pid, exe, profile) {
  try {
    fs.writeFileSync(appWindowPidFile(), String(pid));
  } catch {
    /* ignore */
  }
  try {
    fs.writeFileSync(appWindowStateFile(), JSON.stringify({ pid, exe, profile }));
  } catch {
    /* ignore */
  }
}

/** 清记录；传了 onlyPid 就只在记录的仍是这个 pid 时清（别把新窗口的记录抹掉） */
function clearAppWindowState(onlyPid) {
  if (onlyPid) {
    const st = readAppWindowState();
    if (st.pid && st.pid !== onlyPid) return;
  }
  for (const f of [appWindowPidFile(), appWindowStateFile()]) {
    try {
      fs.unlinkSync(f);
    } catch {
      /* ignore */
    }
  }
}

/** 记着的那扇独立窗口还活着就返回它的 pid，否则 0 */
function activeAppPid() {
  const st = readAppWindowState();
  return pidAlive(st.pid) ? st.pid : 0;
}

/** 按窗口标题找「弹幕雷达」的窗口并提到前台（不限 pid：浏览器标签页也算） */
function focusAnyWindow() {
  return new Promise((resolve) => {
    const script = path.join(ROOT, 'tools', 'focus.ps1');
    if (!fs.existsSync(script)) return resolve(false);
    const { execFile } = require('node:child_process');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Title', '弹幕雷达'],
      { timeout: 3000 },
      (err, stdout) => resolve(!err && String(stdout).includes('FOCUSED'))
    );
  });
}

/**
 * 把已经开着的窗口提到最前面。
 * 只按「窗口标题含 弹幕雷达」找（tools/focus.ps1，SetForegroundWindow）——
 * 白页窗口的标题是 `127.0.0.1_/`，匹配不到，正好被当成「不是好窗口」。
 * 不再退回 AppActivate(pid)：同进程的普通 Edge 窗口会被误当成独立窗口，
 * 日志报 focused、用户却看不到面板。
 */
function pidIsAppWindow(pid) {
  // 只看「进程活没活」会把浏览器标签页当成独立窗口：标签页标题里也有「弹幕雷达」，
  // 于是每次点按钮都只是把标签页提到前台，看起来像「打不开独立窗口」。
  // 用异步 execFile：同步版会卡住主线程最多 2 秒。
  phase(PH.FOCUS_BEGIN);
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
      { timeout: 2000, windowsHide: true },
      (err, stdout) => {
        phase(PH.FOCUS_END);
        resolve(!err && String(stdout || '').includes('--app='));
      }
    );
  });
}

/** 只检查记录里的窗口是否真的还在（不聚焦）；进程活着不等于窗口还在 */
function probeAppWindow(pid) {
  return new Promise((resolve) => {
    if (!pidAlive(pid)) return resolve(false);
    const script = path.join(ROOT, 'tools', 'focus.ps1');
    if (!fs.existsSync(script)) return resolve(false);
    const { execFile } = require('node:child_process');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-TargetPid', String(pid), '-Title', '弹幕雷达', '-Probe'],
      { timeout: 3000 },
      (err, stdout) => resolve(!err && String(stdout).includes('FOCUSED'))
    );
  });
}

async function focusAppWindow(pid) {
  if (!pidAlive(pid)) return false;
  if (!(await pidIsAppWindow(pid))) return false;
  phase(PH.FOCUS_BEGIN);
  const { execFile } = require('node:child_process');
  const script = path.join(ROOT, 'tools', 'focus.ps1');
  return new Promise((resolve) => {
    if (!fs.existsSync(script)) {
      phase(PH.FOCUS_END);
      return resolve(false);
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-TargetPid', String(pid), '-Title', '弹幕雷达'],
      { timeout: 3000 },
      (err, stdout) => {
        phase(PH.FOCUS_END);
        resolve(!err && String(stdout).includes('FOCUSED'));
      }
    );
  });
}

/** 找出所有命令行里带这个 profile 目录的 Edge/Chrome 进程并结束（含子进程） */
function closeProfileWindows(profile) {
  return new Promise((resolve) => {
    if (!profile) return resolve(0);
    const { execFile } = require('node:child_process');
    const ps =
      `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | ` +
      `Where-Object { $_.CommandLine -like '*${profile.replace(/\\/g, '\\\\')}*' } | ` +
      `ForEach-Object { $_.ProcessId }`;
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 4000 }, (err, stdout) => {
        if (err || !stdout) return resolve(0);
        const pids = String(stdout)
          .split(/\s+/)
          .map((s) => Number(s))
          .filter((n) => Number.isInteger(n) && n > 0);
        if (!pids.length) return resolve(0);
        let left = pids.length;
        for (const p of pids) {
          try {
            execFile('taskkill', ['/PID', String(p), '/T', '/F'], () => {
              if (--left === 0) resolve(pids.length);
            });
          } catch {
            if (--left === 0) resolve(pids.length);
          }
        }
      });
    } catch {
      // 沙箱/受限环境里 spawn 可能直接抛 EPERM：清不掉不等于开不了窗，继续往下走
      resolve(0);
    }
  });
}

/** 配置目录要能写；写不进去（被别的权限级别占用/ACL 异常）就换到 %LOCALAPPDATA% 下 */
function usableProfile(preferred, tag) {
  try {
    fs.mkdirSync(preferred, { recursive: true });
    const probe = path.join(preferred, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return preferred;
  } catch {
    const base = process.env.LOCALAPPDATA || process.env.TEMP || ROOT;
    const alt = path.join(base, 'DanmuRadar', `${tag || 'window'}-profile`);
    try {
      fs.mkdirSync(alt, { recursive: true });
      console.log(`[界面] 配置目录不可用，改用 ${alt}`);
      return alt;
    } catch {
      return preferred;
    }
  }
}

async function closeOldAppWindow() {
  const st = readAppWindowState();
  const pid = st.pid;
  if (!pidAlive(pid)) {
    clearAppWindowState();
    return true;
  }
  closingAppWindowPid = pid;
  // 必须连子进程一起结束：浏览器主进程退了，渲染/GPU 子进程还会攥着 profile 一会儿，
  // 这时抢先 spawn 新窗口，浏览器会把它降级成一个停在 127.0.0.1/ 的白页。
  await killTree(pid);
  // 等 profile 锁真正释放，否则新窗口还是会被转交成白页
  for (let i = 0; i < 20 && pidAlive(pid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 600));
  // 除了自己记录的 pid，把任何还在用这份 profile 的浏览器也清掉：
  // 高权限（管理员）起的那个会攥着配置目录，普通权限的新窗口拿不到它，只能开出白页。
  if (st.profile) await closeProfileWindows(st.profile);
  clearAppWindowState();
  // 杀不掉（比如它是以管理员身份起的）就别再拿同一份 profile 硬开
  return !pidAlive(pid);
}

/** 起一个 --app 窗口；返回子进程（失败返回 null）。退出回调负责托盘/停采集那套语义 */
function launchAppWindow(exe, url, profile) {
  const { spawn } = require('node:child_process');
  try {
    fs.mkdirSync(profile, { recursive: true });
  } catch {
    /* ignore */
  }
  // 不再指定 --user-data-dir：实测自建配置目录在服务里创建时会开出白页
  // （目录在、进程在、标题空、页面不加载），而共用默认配置 1.8 秒就正常加载。
  // 代价是窗口与用户日常浏览共用一份配置，好处是再没有「配置被别的实例占着」这类问题。
  const argv = [
    `--app=${url}`,
    '--window-size=1360,820',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
  ];
  const p = spawn(exe, argv,
    // 不用 detached：实测 detached:true 起的 --app 窗口出现过「进程在、标题空、页面不加载」的白页，
    // 去掉 detached 后正常；配合下面的 unref()，窗口照样能活过父进程。
    { stdio: 'ignore', windowsHide: false }
  );
  p.on('error', (err) => {
    console.log(`[界面] 打开独立窗口失败：${err.code || err.message}（${exe}）`);
  });
  p.on('spawn', () => {
    console.log(`[界面] 已打开独立窗口（${path.basename(exe)}）`);
    writeAppWindowState(p.pid, exe, profile);
  });
  p.unref();
  appWindowChild = p;
  const startedAt = Date.now();
  p.on('exit', (code) => {
    const lived = Date.now() - startedAt;
    if (appWindowChild === p) appWindowChild = null;
    // 是我们自己为了重开而关掉的旧窗口：不算用户关窗，也别再开标签页
    if (closingAppWindowPid && closingAppWindowPid === p.pid) {
      closingAppWindowPid = 0;
      return;
    }
    clearAppWindowState(p.pid);
    // 刚起来就退：多半是浏览器把请求转给了同 profile 的旧进程，或直接报错。
    // 这时不能当成「用户关了窗口」。若外层正在重试别的浏览器，就交给外层处理，别重复开。
    if (lived < 5000) {
      if (clients.size > 0 || openingUi) return;
      console.log(`\n[界面] 独立窗口没能起来（${lived}ms 后退出，code=${code}），改用浏览器标签打开。`);
      openBrowser({ noApp: true });
      return;
    }
    // 还有别的界面连着（比如浏览器标签还开着），就不算「关掉程序」
    if (clients.size > 0) {
      console.log('\n[界面] 独立窗口已关闭，但还有别的界面在用，继续采集。');
      return;
    }
    const ui = getUISettings();
    if (ui.closeAction === 'tray') {
      console.log('\n[界面] 窗口已关闭，按设置缩到系统托盘。');
      void ensureTray();
      return;
    }
    if (!ui.stopOnWindowClose) return;
    console.log('\n[界面] 独立窗口已关闭 → 按设置停止采集。');
    shutdown('窗口关闭');
  });
  return p;
}

/** 杀掉一个进程及其子进程（浏览器主进程退了，渲染子进程还会攥着 profile） */
async function killTree(pid) {
  if (!pid) return;
  await new Promise((resolve) => {
    const { execFile } = require('node:child_process');
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve());
    } catch {
      resolve();
    }
  });
}

/** 等一个新界面连上 SSE；连上说明页面真的起来了（白页永远不会连） */
function waitForClient(before, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (clients.size > before) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, 150);
    };
    tick();
  });
}

/** 用 --app 开一个没有地址栏/标签页的独立窗口，像桌面软件 */
async function openAppWindow() {
  if (DRY_RUN) {
    console.log('[界面] [dry] 会打开独立窗口');
    return true;
  }
  openingUi = true;
  try {
    // 已经有窗口就把它提到前台，不关掉重开：重开会丢掉滚动位置和当前筛选，
    // 而且「关掉再开」的空档里浏览器还攥着配置目录，正是之前白屏的温床。
    const alive = activeAppPid();
    if (alive) {
      const exists = await probeAppWindow(alive);
      if (exists) {
        if (await focusAppWindow(alive)) {
          console.log('[界面] 窗口已经开着，已提到前台');
          await ensureTray();
          return true;
        }
        console.log('[界面] 有窗口但提不到前台（权限级别不同），关掉重开');
      } else {
        clearAppWindowState(alive);
        console.log('[界面] 记录的独立窗口已不在，清掉旧状态后重开');
      }
    }
    const url = `http://${HOST}:${PORT}/`;
    const cands = browserCandidates();
    if (!cands.length) {
      console.log('[界面] 没找到 Chrome / Edge，无法打开独立窗口');
      return false;
    }
    try {
      const oldPid = activeAppPid();
      if (oldPid && !(await pidIsAppWindow(oldPid))) {
        console.log("[界面] 记录的进程不是独立窗口，跳过关闭它");
      } else {
        await closeOldAppWindow();
      }
    } catch (err) {
      console.log(`[界面] 关闭旧窗口时出错（继续）：${err.message}`);
    }
    // 逐个浏览器试：一个连不上界面（白屏）就关掉换下一个。
    // Chrome 在前 —— 机器上存在「管理员权限的 Edge」时，普通权限的 Edge 开出来只会是白页或权限框。
    for (const exe of cands) {
      const name = browserName(exe);
      try {
        const profile = usableProfile(profileFor(exe), name);
        // 同 profile 的后台残留进程会抢先接管新窗口，必须先清干净
        await closeProfileWindows(profile);
        const before = clients.size;
        const p = launchAppWindow(exe, url, profile);
        if (!p) continue;
        await ensureTray();
        // 白页不会连 SSE：给它 6 秒，连不上就认作白屏，关掉换下一个
        if (await waitForClient(before, 2500)) return true;
        console.log(`[界面] ${name} 的独立窗口没连上界面（白屏），关掉再试下一个浏览器。`);
        // 标记成「我们自己关的」，否则 exit 回调会把它当成用户关窗，按设置把采集也停掉
        closingAppWindowPid = p.pid;
        await killTree(p.pid);
        clearAppWindowState(p.pid);
      } catch (err) {
        console.log(`[界面] 打开 ${name} 独立窗口出错（换下一个）：${err.message}`);
      }
    }
    console.log('[界面] 所有浏览器都没开出可用的独立窗口，改用浏览器标签打开。');
    return openBrowser({ noApp: true, force: true });
  } catch (err) {
    console.log(`[界面] 打开独立窗口失败：${err.message}`);
    return false;
  } finally {
    openingUi = false;
  }
}

function openBrowser(opts = {}) {
  // 端口必须是确定的数字：拼出 http://127.0.0.1:0 这类地址时浏览器会把它当 80 端口，
  // 打开一个永远不会有人应答的白页，比「没打开」更难排查。
  if (!Number.isInteger(PORT) || PORT <= 0) {
    console.log(`[界面] 端口无效（${PORT}），跳过自动打开`);
    return Promise.resolve(false);
  }
  const url = `http://${HOST}:${PORT}`;
  const { spawn } = require('node:child_process');
  const run = (cmd, args) =>
    new Promise((resolve) => {
      try {
        const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
        p.on('error', () => resolve(false));
        p.on('spawn', () => {
          p.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });

  return (async () => {
    const mode = opts.force ? 'browser' : process.env.DANMU_WINDOW || getUISettings().windowMode;
    if (mode === 'none' && !opts.force) return false;

    // 把「按哪个设置开的」打出来，启动行为不对时一眼能看出是设置没存、还是被环境变量盖了
    if (!opts.force) {
      const from = process.env.DANMU_WINDOW ? '环境变量 DANMU_WINDOW' : '设置里的「窗口模式」';
      const label = mode === 'browser' ? '浏览器标签' : mode === 'none' ? '不自动打开' : '独立窗口';
      console.log(`[界面] 启动方式：${label}（来自${from}）`);
    }
    if (DRY_RUN) return true;

    // 实际要打开的地址写进日志：出问题时能一眼看出是地址错了还是窗口没起来
    console.log(`[界面] 打开 ${url}/`);

    if (process.platform !== 'win32') {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const args = mode === 'app' && process.platform === 'darwin' ? ['-a', 'Google Chrome', '--args', `--app=${url}`] : [url];
      return await run(opener, args);
    }
    if (!opts.noApp && mode !== 'browser' && (await openAppWindow())) return true;

    // 不再「只要进程起来了就算打开」——cmd start 会立刻返回 0，用户却可能只看到一个权限框。
    // 现在必须等到真的有一页连上 SSE 才算成功；15 秒内都不行就往上抛失败，让界面给明确提示。
    // 已经有一页开着就把它提出来，绝不另起浏览器进程
    // 用户明确点「开浏览器窗口」时必须真的开一个，不能被「把已有窗口提到前台」吞掉
    if (!opts.force && (await focusAnyWindow())) {
      console.log('[界面] 已经有一页开着，直接切过去了');
      return true;
    }

    // 只用资源管理器去开：走的是用户当前那个浏览器实例（新增一个标签页），
    // 不新起进程、不碰自建配置目录，所以不会再出现白窗和「以提升的权限运行」的弹窗。
    const before = clients.size;
    const okExplorer = await run('explorer.exe', [`${url}/`]);
    if (!okExplorer) await run('rundll32', ['url.dll,FileProtocolHandler', `${url}/`]);
    if (await waitForClient(before, 4000)) {
      await ensureTray();
      return true;
    }
    console.log('[界面] 没能打开可用的浏览器窗口，界面里会提示手动打开地址。');
    return false;
  })();
}

server.listen(PORT, HOST, async () => {
  timing.mark('listen');
  // 端口已经能用了，说明这次是正常启动：清掉上次的「用户主动退出」标记。
  clearStoppedFlag();

  // 检索流水线搬到 worker；这里不 await：端口先能用，worker 就绪前的检索请求由
  // search-service 排队，超时/不可用返回 503，不阻塞启动。
  searchService.init({
    dbPath: store.path,
    store,
    log: (m) => console.warn(m),
    checkpoint: () => {
      try {
        return store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      } catch {
        return null;
      }
    },
  });
  searchService.startWarm();
  timing.mark('search-service-init');
  statsService.init({ store, log: (m) => console.warn(m) });
  timing.mark('stats-service-init');
  // 后台续建 FTS（默认开，DANMU_FTS_BUILD=0 跳过）；不 await，构建期间检索继续走旧路径。
  ftsService.start(store, { log: (m) => console.warn(m) });
  // 周期性 WAL 回收：建索引/导入/清理会留下几百 MB WAL，靠 close 时一次 TRUNCATE 不够。
  // 观测开关：DANMU_CKPT=0 时完全不 spawn（不是只打日志）。
  const ckptDisabled = process.env.DANMU_CKPT === '0';
  if (ckptDisabled) console.log('[维护] ckpt worker 已禁用（DANMU_CKPT=0）');
  // 每 30 秒检查一次；主连接 total_changes() 没变 = 期间没有写入，不用 spawn worker。
  let lastCkptChanges = null;
  const walTimer = ckptDisabled ? null : setInterval(() => {
    if (maintenanceBusy || floodBusy || statsService.isBusy() || ckptService.isBusy()) return;
    let changes = null;
    try {
      changes = Number(store.db.prepare('SELECT total_changes() AS n').get().n) || 0;
    } catch {
      /* 读不到就照常检查，不让一次查询失败卡住回收 */
    }
    if (changes != null && lastCkptChanges === changes) return;
    ckptService
      .run({ dbPath: store.path })
      .then((out) => {
        if (!out || out.ok === false) {
          console.warn(`[维护] wal checkpoint 失败：${(out && out.error) || 'unknown'}`);
          return;
        }
        const r = out.result || {};
        // 只有 WAL 全部回收（log===0）才算这一轮检查完成；被长读饿住（log>0）时
        // 不记水位，下个 tick 会重试，不能因为写入停了就一直跳过。
        if (changes != null && Number(r.log) === 0) lastCkptChanges = changes;
        const ms = Math.round(out.ms || 0);
        if (r.log > 0 || ms >= 500) {
          console.log(
            `[维护] wal checkpoint ${ms}ms busy=${r.busy} log=${r.log} checkpointed=${r.checkpointed}`
          );
        }
        if (ms > 2000) console.warn(`[维护] wal checkpoint 偏慢 ${ms}ms（worker）`);
      })
      .catch((err) => console.warn(`[维护] wal checkpoint 失败：${err.message}`));
  }, 30 * 1000);
  walTimer?.unref?.();
  console.log('');
  console.log('  弹幕雷达 · 斗鱼弹幕统计工具');
  console.log(`  ▶ http://${HOST}:${PORT}`);
  console.log(`  ▶ 数据文件 ${store.path}`);
  // 启动统计不能放在 listen 回调里同步跑：冷页时这是一次 15–25 秒的全量扫，
  // 会把「端口已经起来」变成「页面打不开」。延后执行，先让服务可用。
  setTimeout(() => {
    try {
      // 把库的实际情况写进日志：以后「库怎么空了/房间怎么还在」一看日志就有答案
      const s = statsService.get();
      if (s.pending) console.log(`  ▶ 库状态统计中…（${store.listRooms().length} 个房间）`);
      else console.log(`  ▶ 库内 ${s.total} 条 / ${s.users} 用户 / ${store.listRooms().length} 个房间`);
    } catch (err) {
      console.log(`  ▶ 库状态读取失败：${err.message}`);
    }
  }, 3000);
  console.log('');

  if (process.env.DANMU_OPEN === '1') openBrowser();

  timing.mark('before-restore');
  collector.restore();
  timing.mark('restore-returned');

  // 用户索引要全表聚合一次（约 3 秒），放到启动后后台做；之后 /api/users 直接读内存。
  timing.mark('warm-user-index-before');
  const warmPromise = store.warmUserIndex();
  timing.mark('warm-user-index-returned');
  warmPromise.then((rows) => {
    timing.mark('user-index', String(rows.length || 0));
    if (rows.length) console.log(`  ▶ 用户索引 ${rows.length} 人`);
  }).catch(() => {});

  // 上次改前后缀中途退出：stem 可能只重算了一半，启动后后台补完。
  timing.mark('affix-check');
  if (store.metaGet('affixes_dirty') === '1') {
    setTimeout(() => {
      store
        .applyAffixes(store.getAffixes(), { onProgress: (x) => broadcast('affixprogress', x) })
        .then((r) => console.log(`[维护] 启动补算前后缀 ${r.changed}/${r.total} 条`))
        .catch((err) => console.warn(`[维护] 启动补算前后缀失败：${err.message}`));
    }, 3000).unref?.();
  }

  // 自愈：库里有大量弹幕却没有任何潮记录（外部合并/换库后常见）。
  // 绝不能在主线程全量重建：47 万库实测 951s，162 万会小时级；这里只告警，等 worker。
  timing.mark('self-heal-schedule');
  setTimeout(() => {
    try {
      const total = statsService.get().total;
      const events = store.db.prepare('SELECT COUNT(*) AS c FROM flood_events').get().c;
      if (total > 1000 && events === 0) {
        console.warn(
          `[维护] 库内 ${total} 条但没有潮记录，跳过主线程全量重建（需 worker；先只告警）`
        );
      }
    } catch (err) {
      console.log(`[维护] 潮记录自检失败：${err.message}`);
    }
  }, 5000).unref?.();

  // 浏览器标签模式没法拦「关窗口」，只能看界面连接断没断：断了给一段宽限期，还不回来就退出。
  setInterval(uiMonitor, 2000).unref?.();
  timing.mark('listen-callback-done');
});

let closing = false;

/** 界面全断开 → 按 closeAction 处理（缩托盘 / 宽限后停止） */
let lastTrayTry = 0;
function uiMonitor() {
  const s = getUISettings();
  if (!uiAttached) return;
  // 临时实例没有托盘，也就没有「缩到托盘」这条路径；不要在 30 秒循环里反复尝试
  if (NO_TRAY) return;

  // 托盘要一直有人看着：图标可能因为脚本自己退出、系统重启资源管理器而消失，
  // 而这时候界面往往正开着（下面会因为 clients>0 提前 return），没人补。
  if (s.closeAction === 'tray' && !trayAlive() && Date.now() - lastTrayTry > 30000) {
    lastTrayTry = Date.now();
    ensureTray().then((tray) => {
      if (tray === 'spawned') console.log('[托盘] 图标不见了，已重新拉起');
      else if (tray === 'starting') console.log('[托盘] 图标不见了，正在重新拉起');
      else if (tray === 'failed') console.log('[托盘] 图标不见了，重新拉起失败');
    });
  }

  if (clients.size > 0) {
    if (graceSince) console.log('[界面] 界面回来了，取消退出倒计时。');
    graceSince = 0;
    return;
  }

  // 缩托盘：界面断开就把托盘图标拉起来，这样「关了窗口采集还在」是真的成立
  if (s.closeAction === 'tray') {
    if (trayAlive()) return;
    if (Date.now() - lastTrayTry < 30000) return;
    lastTrayTry = Date.now();
    ensureTray().then((tray) => {
      console.log(
        tray !== 'failed'
          ? '[界面] 界面已断开，已缩到系统托盘，采集继续（双击托盘图标回到界面）'
          : '[界面] 界面已断开，托盘没能启动（采集仍在继续）'
      );
    });
    return;
  }

  if (!s.stopOnWindowClose) return;
  if (!graceSince) {
    graceSince = Date.now();
    console.log(`[界面] 界面已断开，${s.graceSec} 秒内没有重新打开就停止采集。`);
    return;
  }
  if (Date.now() - graceSince >= s.graceSec * 1000) {
    console.log('\n[界面] 界面关闭且宽限期已过 → 停止采集。');
    shutdown('界面关闭');
  }
}

async function shutdown(sig) {
  if (closing) return;
  closing = true;
  // 用户主动退出（托盘/界面/信号）落标记，看门狗看到后暂停 10 分钟再接管。
  markStopped(sig);
  console.log(`\n[退出] 收到 ${sig}，正在落盘…`);
  try {
    stopTray();
  } catch {
    /* ignore */
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      statsService.persist(true);
      statsService.stop();
      ftsService.stop();
      store.close();
    } catch {
      /* ignore */
    }
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  const hardTimer = setTimeout(finish, 5000);
  if (hardTimer.unref) hardTimer.unref();
  try {
    server.close();
    server.closeIdleConnections?.();
  } catch {
    /* ignore */
  }
  // 先通知 SSE 客户端断开，避免 close 一直等长连接
  for (const res of [...clients]) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
  try {
    collector.stopAll();
    collector.flush(); // 缓冲里最多还压着 800ms 的弹幕，退出前必须落盘
  } catch {
    /* ignore */
  }
  // 等在途 API 请求收尾（最多 3 秒）；超时由上面的 5 秒兜底强制退出。
  const deadline = Date.now() + 3000;
  while (inflight.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  clearTimeout(hardTimer);
  finish();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
