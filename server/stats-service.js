'use strict';

/**
 * 统计快照服务：主线程只读内存快照，实际聚合放在独立 worker。
 * - 没有快照时先返回上次持久化到 meta 的结果；
 * - 上一次没跑完不排下一次；
 * - 间隔 = max(地板, 3 × 上次耗时)；库 >500MB 时地板 10 分钟，耗时 >60s 再翻倍。
 * 房间汇总（全表按 rid 聚合）单独低频跑（5 分钟），结果也落 meta；
 * 主线程永远不调用 store.messageRoomSummary()。
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { phase } = require('./watchdog');
const { PH } = require('./phases');

const MIN_INTERVAL_MS = 30 * 1000;
const BIG_DB_BYTES = 500 * 1024 * 1024;
const BIG_DB_INTERVAL_MS = 10 * 60 * 1000;
const ROOMS_INTERVAL_MS = 5 * 60 * 1000;
const PERSIST_EVERY_MS = 60 * 1000;
const META_KEY = 'stats_snapshot';
const ROOMS_KEY = 'rooms_snapshot';

const EMPTY = { total: 0, users: 0, first: 0, last: 0, today: 0, dbBytes: 0, pending: true };

class StatsService {
  constructor() {
    this.store = null;
    this.worker = null;
    this.snapshot = null;
    this.busy = false;
    this.timer = null;
    this.lastPersist = 0;
    this.lastDur = 0;
    this.rooms = null;
    this.roomsAt = 0;
    this.roomsBusy = false;
    this.roomsWorker = null;
    this.roomsTimer = null;
    this.mode = process.env.DANMU_STATS_SQL === 'split' ? 'split' : 'merged';
    this.log = (m) => console.log(m);
  }

  init({ store, log }) {
    this.store = store;
    if (log) this.log = log;
    try {
      const raw = store.metaGet(META_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved && typeof saved.total === 'number') this.snapshot = { ...saved, persisted: true };
      }
    } catch (err) {
      this.log(`[统计] 读取持久化快照失败：${err.message}`);
    }
    try {
      const rawRooms = store.metaGet(ROOMS_KEY);
      if (rawRooms) {
        const saved = JSON.parse(rawRooms);
        if (Array.isArray(saved)) this.rooms = saved;
      }
    } catch (err) {
      this.log(`[房间] 读取持久化汇总失败：${err.message}`);
    }
    this.schedule(0);
    this.scheduleRooms(5000);
  }

  /** 主线程唯一入口：只读快照，绝不触发计算。 */
  get() {
    return this.snapshot ? { ...this.snapshot } : { ...EMPTY };
  }

  /** 房间汇总缓存；没有就返回 null，调用方不得回退到同步查询。 */
  getRooms() {
    return this.rooms;
  }

  /** 请求刷新房间汇总（异步，不阻塞）；5 分钟内不重复排。 */
  requestRooms() {
    if (this.roomsBusy || !this.store) return;
    if (this.rooms && Date.now() - this.roomsAt < 60 * 1000) return;
    this.scheduleRooms(0);
  }

  schedule(delay) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), Math.max(0, delay));
    if (this.timer.unref) this.timer.unref();
  }

  scheduleRooms(delay) {
    if (this.roomsTimer) clearTimeout(this.roomsTimer);
    this.roomsTimer = setTimeout(() => this.runRooms(), Math.max(0, delay));
    if (this.roomsTimer.unref) this.roomsTimer.unref();
  }

  nextDelay() {
    const big = (this.snapshot && this.snapshot.dbBytes) > BIG_DB_BYTES;
    let d = Math.max(big ? BIG_DB_INTERVAL_MS : MIN_INTERVAL_MS, Math.round(this.lastDur * 3));
    if (this.lastDur > 60000) d = Math.max(d, Math.round(this.lastDur * 4));
    return d;
  }

  run() {
    if (this.busy || !this.store) return;
    this.busy = true;
    const w = new Worker(path.join(__dirname, 'stats-worker.js'), {
      workerData: { dbPath: this.store.path, mode: this.mode },
    });
    this.worker = w;
    w.once('message', (msg) => {
      this.busy = false;
      this.worker = null;
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
      if (msg && msg.ok) {
        const first = !this.snapshot;
        this.snapshot = { ...msg.stats, at: Date.now(), durMs: Math.round(msg.stats.durMs) };
        this.lastDur = msg.stats.durMs;
        this.persist();
        if (first || msg.stats.durMs > 3000) {
          this.log(`[统计] 快照 total=${this.snapshot.total} users=${this.snapshot.users} dur=${this.snapshot.durMs}ms impl=${this.snapshot.impl}`);
        }
      } else {
        this.log(`[统计] worker 失败：${(msg && msg.error) || 'unknown'}`);
      }
      this.schedule(this.nextDelay());
    });
    w.once('error', (err) => {
      this.busy = false;
      this.worker = null;
      this.log(`[统计] worker 错误：${err.message}`);
      this.schedule(MIN_INTERVAL_MS);
    });
  }

  runRooms() {
    if (this.roomsBusy || !this.store) return;
    this.roomsBusy = true;
    const w = new Worker(path.join(__dirname, 'rooms-worker.js'), {
      workerData: { dbPath: this.store.path },
    });
    this.roomsWorker = w;
    w.once('message', (msg) => {
      this.roomsBusy = false;
      this.roomsWorker = null;
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
      if (msg && msg.ok && Array.isArray(msg.rooms)) {
        this.rooms = msg.rooms;
        this.roomsAt = Date.now();
        try {
          this.store.metaSet(ROOMS_KEY, JSON.stringify(this.rooms));
        } catch (err) {
          this.log(`[房间] 汇总落盘失败：${err.message}`);
        }
        if (msg.ms > 1000) this.log(`[房间] 汇总 ${msg.rooms.length} 个房间耗时 ${Math.round(msg.ms)}ms`);
      } else {
        this.log(`[房间] 汇总失败：${(msg && msg.error) || 'unknown'}`);
      }
      this.scheduleRooms(ROOMS_INTERVAL_MS);
    });
    w.once('error', (err) => {
      this.roomsBusy = false;
      this.roomsWorker = null;
      this.log(`[房间] worker 错误：${err.message}`);
      this.scheduleRooms(ROOMS_INTERVAL_MS);
    });
  }

  persist(force = false) {
    const now = Date.now();
    if (!this.snapshot) return;
    if (!force && now - this.lastPersist < PERSIST_EVERY_MS) return;
    this.lastPersist = now;
    try {
      phase(PH.META_WRITE_BEGIN);
      this.store.metaSet(META_KEY, JSON.stringify(this.snapshot));
      phase(PH.META_WRITE_END);
    } catch (err) {
      this.log(`[统计] 快照落盘失败：${err.message}`);
    }
  }

  refresh() {
    this.schedule(50);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.roomsTimer) clearTimeout(this.roomsTimer);
    this.roomsTimer = null;
    for (const w of [this.worker, this.roomsWorker]) {
      try {
        if (w) w.terminate();
      } catch {
        /* ignore */
      }
    }
    this.worker = null;
    this.roomsWorker = null;
    this.busy = false;
    this.roomsBusy = false;
  }
}

module.exports = new StatsService();
