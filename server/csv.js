'use strict';

/**
 * CSV 拼装：导出功能现在跑在检索 worker 里，主线程和 worker 必须用同一套表头/转义，
 * 否则两边的导出结果会慢慢漂移。这里只放纯函数，不碰 DB、不碰 res。
 */

const CSV_HEAD = ['时间', '房间', 'UID', '昵称', '等级', '粉丝牌', '来源', '命中', '内容'];

function csvCell(v) {
  const s = String(v == null ? '' : v);
  // 表格软件会把 = + - @ 开头的单元格当公式执行；Excel 里前置单引号是纯文本。
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function csvLine(r) {
  return [
    new Date(Number(r.cst) || 0).toLocaleString('zh-CN', { hour12: false }),
    r.room_name,
    r.uid,
    r.nn,
    r.level,
    r.bnn ? `${r.bnn}${r.bl ? ' ' + r.bl : ''}` : '',
    r.source === 'vod' ? '录播' : '直播',
    r.hitType || '',
    r.txt,
  ]
    .map(csvCell)
    .join(',');
}

/** 整份 CSV（含 BOM 和表头）。只在 worker 里用；主线程逐块写，不整份驻留。 */
function buildCsv(rows) {
  const parts = ['\uFEFF' + CSV_HEAD.join(',') + '\r\n'];
  for (const r of rows) parts.push(csvLine(r) + '\r\n');
  return parts.join('');
}

module.exports = { CSV_HEAD, csvCell, csvLine, buildCsv };
