'use strict';

/**
 * 0.7.0 S2：FTS 索引的后台构建入口。
 *
 * 启动后按 5k 一批续建，每批之间 setImmediate 让出事件循环；构建期间
 * `store._ftsReady` 保持 false，analysis.search 继续走旧 instr 路径。
 * 完成后置 true，新路径才启用。
 */

const fts = require('./fts');

let running = false;
let stopped = false;
let ready = false;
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
function hasPending(store) {
  try {
    const last = Number(fts.metaGet(store.db, fts.LAST_ID_KEY) || 0);
    const max = Number(store.db.prepare('SELECT COALESCE(MAX(id),0) c FROM messages').get().c);
    return max > last;
  } catch {
    return false;
  }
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
    const last = Number(fts.metaGet(store.db, fts.LAST_ID_KEY) || 0);
    const max = Number(store.db.prepare('SELECT COALESCE(MAX(id),0) c FROM messages').get().c);
    const lag = Math.max(0, max - last);
    const v = fts.verify(store.db);
    // 落后超过 5 万行就明确退回旧路径，不拿半截索引当完整用。
    if (lag > 50000) {
      ready = false;
      store._ftsReady = false;
      log(`[索引] FTS 落后 ${lag} 行，检索回退旧路径（下一轮继续补）`);
    } else {
      ready = v.indexed === v.expected;
      store._ftsReady = ready;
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
    const before = fts.verify(store.db);
    if (before.complete) {
      ready = true;
      store._ftsReady = true;
      log(`[索引] FTS 已就绪 indexed=${before.indexed}`);
      schedule(store, log, batch);
      return;
    }
    fts.ensure(store.db);
    fts.repairConfig(store.db);
    log(
      `[索引] FTS 构建开始 messages=${before.messages} indexed=${before.indexed} last=${before.lastId}`
    );
    const started = Date.now();
    let total = 0;
    let lastPrint = 0;
    while (!stopped) {
      const r = fts.buildStep(store.db, { batch });
      total += r.rows;
      if (total - lastPrint >= 200000) {
        lastPrint = total;
        const sec = (Date.now() - started) / 1000;
        log(`[索引] FTS 构建 ${total} 行 ${sec.toFixed(1)}s ${(total / Math.max(sec, 0.001)).toFixed(0)} 行/s`);
      }
      if (r.done) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const after = fts.verify(store.db);
    ready = after.complete;
    store._ftsReady = ready;
    log(
      `[索引] FTS 构建${ready ? '完成' : '未完成'} indexed=${after.indexed}/${after.messages} 用时 ${(
        (Date.now() - started) / 1000
      ).toFixed(1)}s`
    );
    if (ready) schedule(store, log, batch);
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

module.exports = { start, stop, isReady };
