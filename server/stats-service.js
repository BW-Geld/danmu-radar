'use strict';

/**
 * 统计快照服务：主线程只读内存快照，实际聚合放在独立 worker。
 * - 没有快照时先返回上次持久化到 meta 的结果；
 * - 上一次没跑完不排下一次；
 * - 间隔 = max(30s, 3 × 上次耗时)，慢的时候自动退到几分钟一次。
 */

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { phase } = require('./watchdog');
const { PH } = require('./phases');

const MIN_INTERVAL_MS = 30 * 1000;
const PERSIST_EVERY_MS = 60 * 1000;
const META_KEY = 'stats_snapshot';

const EMPTY = { total: 0, users: 0, first: 0, last: 0, today: 0, dbBytes: 0, pending: true };

class StatsService {
  constructor() {
    this.store = null;
    this.worker = null;
    this.snapshot = null;
    this.busy = false;
    this.timer = null;
    this.lastPersist = 0;
    this.rooms = null;
    this.roomsAt = 0;
    this.lastDur = 0;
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
    this.schedule(0);
  }

  /** 主线程唯一入口：只读快照，绝不触发计算。 */
  get() {
    return this.snapshot ? { ...this.snapshot } : { ...EMPTY };
  }

  schedule(delay) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), Math.max(0, delay));
    if (this.timer.unref) this.timer.unref();
  }

  run() {
    if (this.busy || !this.store) return;
    this.busy = true;
    const w = new Worker(path.join(__dirname, 'stats-worker.js'), {
      workerData: {
        dbPath: this.store.path,
        mode: this.mode,
        needRooms: !this.rooms || Date.now() - this.roomsAt > 60000,
      },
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
        if (Array.isArray(msg.stats.rooms)) {
          this.rooms = msg.stats.rooms;
          this.roomsAt = Date.now();
        }
        const { rooms: _rooms, roomsMs: _roomsMs, ...rest } = msg.stats;
        this.snapshot = { ...rest, at: Date.now(), durMs: Math.round(msg.stats.durMs) };
        this.lastDur = msg.stats.durMs;
        this.persist();
        if (first || msg.stats.durMs > 3000) {
          this.log(`[统计] 快照 total=${this.snapshot.total} users=${this.snapshot.users} dur=${this.snapshot.durMs}ms impl=${this.snapshot.impl}`);
        }
      } else {
        this.log(`[统计] worker 失败：${(msg && msg.error) || 'unknown'}`);
      }
      this.schedule(Math.max(MIN_INTERVAL_MS, Math.round(this.lastDur * 3)));
    });
    w.once('error', (err) => {
      this.busy = false;
      this.worker = null;
      this.log(`[统计] worker 错误：${err.message}`);
      this.schedule(MIN_INTERVAL_MS);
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

  /** 导入/清理后让下一次尽快重算（不阻塞请求）。 */
  /** 房间汇总由 stats worker 顺带算，主线程只读缓存；没有再退回同步扫。 */
  getRooms() {
    return this.rooms;
  }

  refresh() {
    this.schedule(50);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      if (this.worker) this.worker.terminate();
    } catch {
      /* ignore */
    }
    this.worker = null;
    this.busy = false;
  }
}

module.exports = new StatsService();
