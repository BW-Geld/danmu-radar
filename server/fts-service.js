'use strict';

/**
 * 0.7.0 S2：FTS 索引的后台构建入口。
 *
 * 启动后按 5k 一批续建，每批之间 setImmediate 让出事件循环；构建期间
 * `store._ftsReady` 保持 false，analysis.search 继续走旧 instr 路径。
 * 完成后置 true，新路径才启用。
 *
 * 0.7.1：verify 不再在主线程跑——启动时先按 lag 给初值，交给一次性只读
 * worker 异步确认；周期性 verify 删除，30 秒 tick 只做 O(1) 的 lag 检查。
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const fts = require('./fts');

const LAG_LIMIT = 50000;

let running = false;
let stopped = false;
let ready = false;
let bad = false;
let timer = null;

function isReady() {
  return ready;
}

function stop() {
  stopped = true;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** 只查 MAX(id) 与 last_id，别在每次 tick 做全表 count。 */
function readState(store) {
  const last = Number(fts.metaGet(store.db, fts.LAST_ID_KEY) || 0);
  const max = Number(store.db.prepare('SELECT COALESCE(MAX(id),0) c FROM messages').get().c);
  return { last, max, lag: Math.max(0, max - last) };
}

function hasPending(store) {
  try {
    const { max, last } = readState(store);
    return max > last;
  } catch {
    return false;
  }
}

/** 一次性只读 worker 跑 verify；失败只返回错误，不吞掉。 */
function verifyInWorker(dbPath) {
  return new Promise((resolve) => {
    let w;
    try {
      w = new Worker(path.join(__dirname, 'verify-worker.js'), { workerData: { dbPath } });
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }
    let settled = false;
    const settle = (out) => {
      if (settled) return;
      settled = true;
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
      resolve(out);
    };
    w.once('message', (msg) => settle(msg));
    w.once('error', (err) => settle({ ok: false, error: err.message }));
    w.once('exit', (code) => {
      if (!settled) settle({ ok: false, error: `verify worker 提前退出 code=${code}` });
    });
    w.unref?.();
  });
}

async function catchUp(store, { log, batch }) {
  if (running || stopped) return;
  running = true;
  try {
    let total = 0;
    while (!stopped) {
      const r = fts.buildStep(store.db, { batch });
      total += r.rows;
      if (r.done || !r.rows) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (total > 0) log(`[索引] FTS 增量补 ${total} 行`);
    // 周期检查只做 O(1) 的 lag；完整性问题交给启动时的一次性 verify，
    // 删除/回填在源头同事务维护 fts_bg（prune/deleteRoomData/deleteVod/applyTopicRows）。
    const { lag } = readState(store);
    if (lag > LAG_LIMIT) {
      ready = false;
      store._ftsReady = false;
      log(`[索引] FTS 落后 ${lag} 行，检索回退旧路径（下一轮继续补）`);
    } else if (!bad) {
      ready = true;
      store._ftsReady = true;
    }
  } catch (err) {
    log(`[索引] FTS 增量失败：${err.message}`);
  } finally {
    running = false;
  }
}

async function start(store, { log = console.warn, batch = 5000 } = {}) {
  // 构建入口常驻：即使 DANMU_FTS=0（搜索仍走旧路径），索引也要在后台补齐，
  // 这样 S4 打开开关时不用再等一次全量。测试可用 DANMU_FTS_BUILD=0 跳过。
  if (process.env.DANMU_FTS_BUILD === '0') {
    log('[索引] DANMU_FTS_BUILD=0，跳过 FTS 构建');
    return;
  }
  if (running) return;
  running = true;
  stopped = false;
  try {
    // 先建表再判就绪：空库没有 fts_bg 时不能直接置 ready。
    const hadTable = fts.tableExists(store.db);
    fts.ensure(store.db);
    fts.repairConfig(store.db);
    if (!hadTable) log('[索引] fts_bg 不存在，已创建');

    let { max, lag } = readState(store);
    const hasRows = max > 0;
    // 初值只看 lag：新行没进索引是高频情况，verify 的低频异常由 worker 事后纠正。
    ready = hasRows && lag <= LAG_LIMIT;
    store._ftsReady = ready;
    if (hasRows) {
      log(`[索引] ${ready ? 'FTS 已就绪' : 'FTS 未就绪'} lag=${lag}`);
    } else {
      log('[索引] 空库，FTS 待建');
    }
    schedule(store, log, batch);

    if (lag > 0) {
      const started = Date.now();
      let total = 0;
      let lastPrint = 0;
      while (!stopped) {
        const r = fts.buildStep(store.db, { batch });
        total += r.rows;
        if (total - lastPrint >= 200000) {
          lastPrint = total;
          const sec = (Date.now() - started) / 1000;
          log(
            `[索引] FTS 构建 ${total} 行 ${sec.toFixed(1)}s ${(total / Math.max(sec, 0.001)).toFixed(0)} 行/s`
          );
        }
        if (r.done) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      ({ lag } = readState(store));
      ready = !bad && lag <= LAG_LIMIT;
      store._ftsReady = ready;
      const took = ((Date.now() - started) / 1000).toFixed(1);
      log(`[索引] FTS 构建${ready ? '完成' : '未完成'} lag=${lag} 用时 ${took}s`);
    }

    // 异步确认：不 await，verify 不在启动关键路径上。
    verifyInWorker(store.path)
      .then((r) => {
        if (!r || !r.ok) {
          log(`[索引] verify 失败，保持当前状态：${(r && r.error) || 'unknown'}`);
          return;
        }
        // indexed !== expected 才是真坏（孤儿/缺行）；只有 lag 说明新行还在写入。
        if (!r.table || r.indexed !== r.expected) {
          bad = true;
          ready = false;
          store._ftsReady = false;
          log(
            `[索引] verify 不完整 indexed=${r.indexed} expected=${r.expected} messages=${r.messages}，回退慢路径`
          );
        } else if (!bad) {
          ready = r.lag <= LAG_LIMIT;
          store._ftsReady = ready;
        }
        log(`[索引] verify ${r.ms}ms indexed=${r.indexed} messages=${r.messages}`);
      })
      .catch((err) => log(`[索引] verify 失败，保持当前状态：${err.message}`));
  } catch (err) {
    log(`[索引] FTS 构建失败：${err.message}`);
  } finally {
    running = false;
  }
}

/** 启动构建完成后每 30 秒补一次采集新写入的行；单次最多 2 万行，避免长时间占主线程。 */
function schedule(store, log, batch) {
  if (timer || stopped) return;
  timer = setInterval(() => {
    if (!stopped && hasPending(store)) catchUp(store, { log, batch });
  }, 30000);
  if (timer.unref) timer.unref();
}

module.exports = { start, stop, isReady, verifyInWorker };
