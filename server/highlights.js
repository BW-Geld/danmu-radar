'use strict';

/**
 * 看点巡检的纯逻辑：不碰网络、数据库、定时器，方便单测。
 *
 * 关键约定：
 * - fetchRoomInfo() 返回扁平对象，在播是 status === 'live'，没有 info.room。
 * - 下播判定必须至少观察两次，间隔 >= confirmMs；play.end 常为 0，不拿它单独触发。
 */

const DEFAULT_SWEEP_MS = 3 * 60 * 1000;
const DEFAULT_CONFIRM_MS = 60 * 1000;

/** 读正整数环境变量；测试可把巡检间隔调短，生产默认 3 分钟。 */
function envInt(name, fallback, min) {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.floor(n));
}

/** 只看扁平 status；不要再写 info.room.show_status。 */
function roomIsLive(info) {
  return info && info.status === 'live' ? 1 : 0;
}

function createRoomState(now = 0) {
  return {
    live: 0,
    offlineSince: 0,
    finalized: false,
    firstSeenAt: now,
    lastSeenAt: now,
  };
}

/**
 * 吃一次观察，返回新状态和是否该发 final。
 * - 第一次非在播只记 offlineSince；
 * - 距 first offline >= confirmMs 才 final；
 * - final 成功后由调用方 markFinalized()，避免每轮重复；
 * - 回到在播立即清零 streak/finalized。
 */
function observeRoom(prev, live, now, confirmMs = DEFAULT_CONFIRM_MS) {
  const state = prev ? { ...prev } : createRoomState(now);
  state.lastSeenAt = now;
  if (!state.firstSeenAt) state.firstSeenAt = now;

  if (live) {
    state.live = 1;
    state.offlineSince = 0;
    state.finalized = false;
    return { state, final: false };
  }

  state.live = 0;
  if (!state.offlineSince) state.offlineSince = now;
  const final = !state.finalized && now - state.offlineSince >= confirmMs;
  return { state, final };
}

function markFinalized(state) {
  state.finalized = true;
  return state;
}

/**
 * 巡检范围：默认只含 collector 里真正在采的房间。
 * storedRooms 是 rooms 表里已停止采集、但还没删的房间（不是 UI 上的 archived）；
 * 它们默认不扫，只有显式 includeStored 才纳入。
 * onlyRids 用于 5 秒补跑，避免把全量房间再扫一遍。
 */
function selectHighlightRooms({
  collectorRooms = [],
  storedRooms = [],
  includeStored = false,
  onlyRids = null,
} = {}) {
  const map = new Map();
  for (const r of collectorRooms) {
    const rid = Number(r && r.rid);
    if (rid) map.set(rid, r);
  }
  if (includeStored) {
    for (const r of storedRooms) {
      const rid = Number(r && r.rid);
      if (rid && !map.has(rid)) map.set(rid, r);
    }
  }

  let out = [...map.values()];
  if (onlyRids && onlyRids.size) {
    out = out.filter((r) => onlyRids.has(Number(r.rid)));
  }
  return out;
}

module.exports = {
  DEFAULT_SWEEP_MS,
  DEFAULT_CONFIRM_MS,
  envInt,
  roomIsLive,
  createRoomState,
  observeRoom,
  markFinalized,
  selectHighlightRooms,
};