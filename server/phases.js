'use strict';

/**
 * 冻结取证的阶段码。
 * 主线程在重同步调用前后各写一次环形缓冲（SharedArrayBuffer，零 I/O），
 * 卡死时由 watchdog worker 把最后 8 条 dump 到 freeze.log。
 * 新增阶段：这里加常量 + NAMES，然后在调用点包 begin/end。
 */
const PH = {
  STORE_OPEN_BEGIN: 1,
  STORE_OPEN_END: 2,
  STATS_BEGIN: 3,
  STATS_END: 4,
  INSERT_BEGIN: 5,
  INSERT_END: 6,
  AFFIX_BEGIN: 7,
  AFFIX_END: 8,
  BACKFILL_BEGIN: 9,
  BACKFILL_END: 10,
  FLOOD_BEGIN: 11,
  FLOOD_END: 12,
  PRUNE_BATCH_BEGIN: 13,
  PRUNE_BATCH_END: 14,
  CHECKPOINT_BEGIN: 15,
  CHECKPOINT_END: 16,
  LIB_BATCH_BEGIN: 17,
  LIB_BATCH_END: 18,
  COLLECT_BEGIN: 19,
  COLLECT_END: 20,
  SEARCH_BEGIN: 21,
  SEARCH_END: 22,
  EXPORT_BEGIN: 23,
  EXPORT_END: 24,
  HIGHLIGHT_BEGIN: 25,
  HIGHLIGHT_END: 26,
  SNAPSHOT_BEGIN: 27,
  SNAPSHOT_END: 28,
  TRAY_BEGIN: 29,
  TRAY_END: 30,
  FOCUS_BEGIN: 31,
  FOCUS_END: 32,
  STATS_Q1: 33,
  STATS_Q2: 34,
  STATS_Q3: 35,
  COVERAGE_BEGIN: 36,
  COVERAGE_END: 37,
  ROOMS_BEGIN: 38,
  ROOMS_END: 39,
  W_BEGIN: 40,
  W_ROWS: 41,
  W_COMMIT: 42,
  F_DELETE: 43,
  F_INSERT: 44,
  F_SCAN: 45,
  F_PROBE: 46,
};

const NAMES = {};
for (const [k, v] of Object.entries(PH)) NAMES[v] = k;

module.exports = { PH, NAMES };