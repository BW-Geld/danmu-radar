'use strict';

/**
 * 面向用户的自有文案，集中在这里。
 *
 * 规则（tools/copy-lint.js 会检查）：
 * 1. 这里的每个字符串都是「我们说的话」，不得出现 喜欢 / 偏好 / 感兴趣 / 最爱 / 热衷
 *    —— 本工具只做行为归纳，不做心理归因。
 * 2. 证据句用占位符：模板在字典里受检，填充进去的数据（弹幕、类别名、数字）不受检。
 * 3. web/app.js 里新写的中文字符串必须引用 COPY，或在同一行标注 `// copy-ok: 理由`。
 *
 * 同时供 Node（require）和浏览器（<script src="/copy.js">）使用。
 */
(function (root, factory) {
  const COPY = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = COPY;
  if (root) root.COPY = COPY;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  return {
    DIM: {
      activity: '活跃度',
      loyalty: '房间黏性',
      diversity: '话题多样性',
      aggression: '对立倾向',
      bot: '程序化倾向',
      
    },

    LABEL: {
      thin: '样本偏少',
      loyal: '本房常驻',
      roam: '跨房活跃',
      repeat: '高频复读',
      toxic: '对立性发言偏多',
      ad: '疑似引流',
      lotto: '抽奖参与多',
      night: '深夜活跃',
      talker: '高频发言',
      lurk: '低频发言',
      bot: '疑似程序化发言',
    },

    TOPIC: {
      event: '活动抽奖',
      ad: '广告引流',
      troll: '对立嘲讽',
      game: '游戏内容',
      ask: '提问互动',
      emo: '情绪反应',
      greet: '打招呼签到',
      anchor: '主播互动',
      chat: '日常闲聊',
    },

    /** 检索结果展开：首发 / 谁在发 */
    DETAIL: {
      title: '看谁在发、本房间最早是谁',
      expand: '展开',
      collapse: '收起',
      originLoading: '本房间最早：查询中…',
      originEmpty: '本房间最早：本地没有记录',
      originFailed: '本房间最早：加载失败',
      sendersLoading: '谁在发：加载中…',
      sendersEmpty: '谁在发：本地没有记录',
      sendersFailed: '谁在发：加载失败',
      sendersTitle: '谁在发（{n} 人）：',
      originWho: '本房间最早：{who} · ',
      originStats: '共 {total} 条 / {users} 人 · 其中被 +1：{plusOne} 次 · 弹幕潮 {floods} 次',
      sampleFrom: '样本取自 {who}',
      firstInRoom: '本房间最早 {date} {time}',
    },

    /** 房间列表：无缓存时只显示占位，不阻塞主线程 */
    ROOM: {
      unknown: '—',
    },

    /** 收藏夹：排序与 +1 口径 */
    FAV: {
      sortBy: '排序',
      byTime: '收藏时间',
      byPlus1: '被 +1 数',
      desc: '倒序 ↓',
      asc: '正序 ↑',
      dirTitle: '切换正序 / 倒序',
      count: '共 {n} 条收藏',
      plusOne: '+1 {n}',
      plus1Hint: '「+1」= 同一种说法的跟发次数（总条数 − 1）。',
    },

    /** 画像图、检索复制、时间线跳检索 */
    PROFILE: {
      hourTitle: '发言时段分布（全量）',
      hourTip: '{time} · {n} 条 · 占 {pct}%',
      hourHint: '0 点 → 23 点 · 悬停看条数和占比',
      dayTip: '{day} · {n} 条 · 点击看当天时间线',
      dayHint: '共 {n} 天有发言 · 最多一天 {max} 条 · 点柱子看那一天',
      copy: '复制',
      copyTitle: '复制这句话',
      copied: '已复制',
      copyFailed: '复制失败，请手动选择文本',
      timelineOpen: '在检索里看这句',
      basisNote: '全量：总数、均长、短文本、夜间、去重；文本类（情绪/广告/对立/节奏/标签证据）：最近 {n} 条样本',
    },

    /** 按日期清理：设置页 */
    MAINT: {
      rangeTitle: '按日期清理',
      from: '开始日期',
      to: '结束日期',
      allRooms: '全部房间',
      preview: '预览要删多少',
      previewing: '正在统计…',
      total: '共 {n} 条弹幕',
      days: '涉及 {n} 天',
      size: '约占 {size}',
      dupes: '同时清理重复留档（dupes）',
      highlights: '同时清理看点（跨场可能不完整）',
      backup: '删除前备份数据库',
      backupHint: '删除量超过 5 万条时默认备份，备份文件在 .dbbackup',
      confirm: '确认删除这些弹幕',
      rangeLabel: '{from} ~ {to} · {room}',
      confirmText: '确认删除 {from} ~ {to}（{room}）共 {n} 条弹幕？此操作不可恢复。',
      previewStale: '日期或房间已变化，请重新预览',
      toNow: '含今天：只清理到 {time} 为止，之后新到的弹幕不会删',
      cancel: '取消',
      removing: '正在删除…已删 {n} 条',
      cancelled: '已取消，已删 {n} 条',
      done: '已删除 {n} 条',
      failed: '清理失败：{msg}',
      noRows: '这个区间没有弹幕',
      selectDates: '请选择开始和结束日期',
      backupRunning: '正在备份数据库，备份完成前不会删除…',
      backupDone: '已备份 {size}，开始删除…',
      dupesRunning: '正在清理重复留档…{n} 条',
      floodRunning: '正在修正弹幕潮事件…',
      moreDays: '…',
    },

    /** 检索服务不可用时的提示（`/api/search` 返回 503，前端直接显示） */
    SEARCH: {
      timeout: '检索较慢（已等待 30 秒），请稍后重试',
      totalBreakdown: '「{q}」精确 {exact} · 同义 {synonym} · 相关 {cooccur}',
      totalOnly: '「{q}」共 {n} 条',
      relatedTip: '相关 = 同场共现挖出的短语，本身不含「{q}」',
      firstHint: '首次检索需要从磁盘读取全部历史，可能要几分钟；之后会快很多',
      unavailable: '检索服务正在启动，请稍后重试',
      queueTimeout: '检索排队超时，请稍后重试',
      busy: '检索忙，请稍后重试',
      cooccurShort: '本地语料还太短，时间窗几乎覆盖全库，共现统计还不成立；继续采集几小时后再试',
      cooccurFew: '命中太少，暂无法挖掘强相关词',
      cooccurTooFewHits: '命中不足 5 条，暂不做强相关扩展',
      cooccurDropped: '已剔除 {n} 个高频常见短语，避免把抽奖口播算进结果',
    },

    /** /api/gaps 的 coverage worker 繁忙/超时提示（503） */
    GAPS: {
      busy: '缺口统计繁忙，请稍后重试',
      timeout: '缺口统计超时（已等待 30 秒），请稍后重试',
      unavailable: '缺口统计暂不可用，请稍后重试',
    },

    /** 录播导入：失败时在界面留错误态 */
    VOD: {
      listFailed: '录播列表加载失败：{msg}',
      previewFailed: '查询失败：{msg}',
    },

    /** 填 {key} 占位符；缺失的键原样保留，方便测试发现漏填 */
    fill(tpl, vars) {
      return String(tpl == null ? '' : tpl).replace(/\{(\w+)\}/g, (all, key) =>
        vars && key in vars ? String(vars[key]) : all
      );
    },

    EVIDENCE: {
      topTopic: '发得最多的是「{cat}」类内容（共 {n} 条）',
      repeat: '有 {n} 条弹幕和别人的话完全重复（复读率 {pct}%）',
      flood: '{n} 条弹幕出现在弹幕潮里（占 {pct}%）',
      fight: '出现 {n} 条对立性措辞',
      ad: '出现 {n} 条疑似引流内容',
      night: '{n} 条弹幕发生在 0–6 点',
      lure: '平均每条 {n} 字，重复率 {pct}%',
      spread: '在 {n} 个房间发过言',
      none: '样本太少，暂无可归纳的行为',
    },

    NOTE: {
      notIdentity: '这里输出的是基于发言的行为归纳，不是身份判定。',
      localOnly: '统计只覆盖本工具采集到的弹幕。',
      thin: '样本少于 {n} 条，结论仅供参考。',
      firstSeen: '本房间内、本工具采集到的第一条，不代表原创。',
      gap: '采集缺口期间的行为没有被记录，相关特征可能偏低（偏差只会少算，不会多算）。',
      gapLine: '有效采集 {eff} 小时，其中 {gap} 分钟因断线缺失。',
    },
  };
});
