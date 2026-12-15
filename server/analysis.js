'use strict';

/** 分析引擎：三路召回检索 + 用户成分画像。 */

const { normalize, keyOf, phraseTokens, segmentsOf, entropy, stem } = require('./text');
const lexicon = require('./lexicon');
const fts = require('./fts');
const { SEARCH_HITS_CAP } = require('./db');
const COPY = require('../shared/copy');
const T = COPY.EVIDENCE;
const fill = COPY.fill;

const WINDOW_MS = 90 * 1000;
/** 共现词真实命中超过这个值就剔除：抽奖/口播短语在全库几万条，并进召回会直接撑爆 cap。 */
const COOC_MAX_HITS = Number(process.env.DANMU_COOC_MAX_HITS || 5000);
/**
 * 高频共现词占总命中超过这个比例也要剔除，不能只等总量撞到 cap。
 * 默认 0.4：实测「哈哈」的共现词「卧槽」占 45.7%，0.5 会放过；需要可用 env 覆盖。
 * 占比分子/分母都按 FTS OR 并集去重，重复命中只算一次（并集 ≤ 求和，占比会更高）。
 */
const COOC_MAX_SHARE = (() => {
  const v = Number(process.env.DANMU_COOC_MAX_SHARE);
  return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.4;
})();
/** 句首/句尾可剥掉的代词与语气词：「我好困啊」→「好困」 */
const TRIM = new Set('我你您他她它们这那的了啊呀吧呢嘛哈哦嗯啦吗么'.split(''));
/** 出现在词中间就说明这是跨句拼接的伪词 */
const INNER_STOP = new Set('的了啊呀吧呢嘛哈哦嗯啦吗么我你您他她它们这那'.split(''));
/** 高频功能词：共现 lift 再高也没信息量（「就是」「真的」几乎和一切词共现） */
const STOP_TERMS = new Set(
  `就是 不是 这个 那个 什么 怎么 可以 现在 一个 没有 知道 时候 感觉 真的 应该 还是 这么 那么
   我们 你们 他们 自己 也是 不是 但是 因为 所以 然后 已经 一下 有点 好像 觉得 可能 不会 不能
   这个 那个 这样 那样 一点 一直 还是 就是 就是说 我的 你的 他的 哈哈哈 哈哈哈哈 笑死`
    .split(/\s+/)
    .filter(Boolean)
);
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
const pct = (v) => Math.round(v * 100);

/** 画像：这些指标只取最近 N 条文本样本，其余（条数/长度/夜间/去重）走全量。 */
const PROFILE_TEXT_SAMPLE = 2000;
const PROFILE_RECENT = 50;
const PROFILE_SAMPLE = 20;

/** db.function 注册失败时的整条全量兜底；口径必须和 SQL 版逐项一致。 */
function profileAggFromRows(rows) {
  let lenSum = 0;
  let shortN = 0;
  let nightN = 0;
  const uniq = new Set();
  for (const m of rows) {
    const txt = String(m.txt == null ? '' : m.txt);
    lenSum += txt.length;
    if (txt.length <= 3) shortN++;
    if (new Date(Number(m.cst)).getHours() < 6) nightN++;
    uniq.add(normalize(txt));
  }
  return { n: rows.length, lenSum, shortN, nightN, uniq: uniq.size };
}

// 同一条件重复检索很常见（改房间/翻回来看）；结果缓存 10 分钟，避免每次都全表扫。
// 代价是刚发的弹幕最多 10 分钟才进检索结果；导入/清理会主动清空，点「检索」不会清。
const SEARCH_CACHE_TTL = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 300;
const SEARCH_CACHE = new Map();

// 画像整页按 uid 缓存 60 秒：100k 条的重用户一次要 1 秒，热页面不必重复算。
// fresh=1 绕过缓存并写回；导入/清理时整表失效。
const PROFILE_CACHE_TTL = 60 * 1000;
const PROFILE_CACHE_MAX = 50;
const PROFILE_CACHE = new Map();

/** 把候选词修干净：剥边、去伪词、去功能词。返回 '' 表示丢弃。 */
function cleanTerm(raw) {
  let s = raw;
  while (s.length > 2 && TRIM.has(s[0])) s = s.slice(1);
  while (s.length > 2 && TRIM.has(s[s.length - 1])) s = s.slice(0, -1);
  if (s.length < 2) return '';
  for (const ch of s) if (INNER_STOP.has(ch)) return '';
  if (STOP_TERMS.has(s)) return '';
  // 纯英文/数字的短碎片（ha、hh、233 之类）基本是笑声或口癖，不当作相关词
  if (/^[a-z0-9]+$/.test(s) && s.length <= 2) return '';
  return s;
}

// ---------------------------------------------------------------- 检索

function reasonOf(ntxt, exactTerm, synonymTerms) {
  if (ntxt.includes(exactTerm)) return { type: 'exact', label: '精确命中' };
  for (const s of synonymTerms) {
    if (s.norm && ntxt.includes(s.norm)) return { type: 'synonym', label: `同义/梗词：${s.word}` };
  }
  return { type: 'exact', label: '精确命中' };
}

/** 从命中结果里挖「强相关」词：窗口共现 + lift */
function mineCooccurrence(store, hits, excludeTerms, log, range = {}) {
  const byRoom = new Map();
  for (const h of hits) {
    if (!byRoom.has(h.rid)) byRoom.set(h.rid, []);
    byRoom.get(h.rid).push(h);
  }

  const scored = new Map();
  const rooms = [...byRoom.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 3);
  let skipped = null;

  for (const [rid, roomHits] of rooms) {
    const sample = store.roomSample(rid, 4000);

    // 弹幕潮窗口必须先剔除：670 条抽奖口令会把「礼盒」「口令」的 lift 顶到天上，
    // 挖出来的强相关词全是营销噪声。注意是「剔除」而不是「加权」——潮表在这里是过滤器。
    const spans = new Map();
    const hitFrom = Math.min(...roomHits.map((h) => Number(h.cst))) - WINDOW_MS;
    const hitTo = Math.max(...roomHits.map((h) => Number(h.cst))) + WINDOW_MS;
    for (const f of store.floodRanges(rid, hitFrom, hitTo)) {
      const arr = spans.get(f.phrase) || [];
      arr.push([Number(f.s), Number(f.e)]);
      spans.set(f.phrase, arr);
    }
    const inFlood = (row) => {
      const arr = spans.get(normalize(row.txt));
      if (!arr) return false;
      const c = Number(row.cst);
      return arr.some(([s, e]) => c >= s && c < e);
    };

    // 先用语料统计「独立成段」的片段：只有真的能独立出现的 bigram 才算词，
    // 否则「是不是明天会胖」会切出「是明」「会胖」这类跨词碎片。
    const segFreq = new Map();
    for (const row of sample) {
      if (inFlood(row)) continue;
      for (const seg of segmentsOf(row.txt)) segFreq.set(seg, (segFreq.get(seg) || 0) + 1);
    }
    const mineTokens = (text) => {
      const out = [];
      for (const raw of phraseTokens(text)) {
        const t = cleanTerm(raw);
        if (!t) continue;
        if (t.length === 2 && !segFreq.has(t)) continue; // 只保留能独立成段的二元词
        out.push(t);
      }
      return out;
    };

    const bg = new Map();
    let bgTotal = 0;
    for (const row of sample) {
      if (inFlood(row)) continue;
      for (const t of mineTokens(row.txt)) {
        bg.set(t, (bg.get(t) || 0) + 1);
        bgTotal++;
      }
    }
    if (!bgTotal) continue;

    // 语料越少，窗口几乎覆盖全量，lift 天然趋近 1 —— 阈值必须跟着放宽
    const liftMin = sample.length >= 400 ? 2.5 : sample.length >= 120 ? 1.8 : 1.4;

    const win = new Map();
    const winDf = new Map();
    const winRows = new Set();
    let winTotal = 0;
    // 挖掘样本只从库/物化表按 (cst,id) 取，不能吃展示行：展示行在 FTS 与 instr
    // 两条路径上来源不同，前 15 条的窗口会跟着漂，共现词和 total 就一起漂。
    let picked = store.sampleHits(rid, 15, { ...range, useHits: !!range.useHits });
    if (!picked.length) picked = roomHits.slice(0, 15);
    for (const h of picked) {
      const rows = store.windowMessages(rid, h.cst - WINDOW_MS, h.cst + WINDOW_MS, 400);
      for (const row of rows) {
        if (inFlood(row)) continue;
        winRows.add(`${row.cst}|${row.txt}`);
        const toks = mineTokens(row.txt);
        for (const t of new Set(toks)) winDf.set(t, (winDf.get(t) || 0) + 1);
        for (const t of toks) {
          win.set(t, (win.get(t) || 0) + 1);
          winTotal++;
        }
      }
    }
    if (winTotal < 50) {
      skipped = skipped || 'few_messages';
      continue;
    }
    // 窗口覆盖了超过一半语料时，「共现」等于「全库同现」，lift 没有意义
    if (sample.length && winRows.size / sample.length > 0.5) {
      skipped = skipped || 'corpus_too_short';
      continue;
    }

    for (const [t, c] of win) {
      if (c < 3) continue;
      if ((winDf.get(t) || 0) < 2) continue;
      if (excludeTerms.some((e) => t.includes(e) || e.includes(t))) continue;
      const lift = c / winTotal / ((bg.get(t) || 0.5) / bgTotal);
      if (lift < liftMin) continue;
      const score = Math.log2(lift) * Math.log2(c + 1);
      const cur = scored.get(t);
      if (!cur || cur.score < score) scored.set(t, { term: t, lift, count: c, score, df: winDf.get(t) });
    }
  }

  // 只留「最长形」：「大树守卫」够用时就不要它的碎片「大树」「树守」
  const all = [...scored.values()];
  const kept = all.filter((a) => {
    return !all.some((b) => {
      if (b === a) return false;
      if (b.term.length <= a.term.length) return false;
      if (!b.term.includes(a.term)) return false;
      return b.df >= a.df * 0.9;
    });
  });

  return { terms: kept.sort((a, b) => b.score - a.score).slice(0, 10), skipped: kept.length ? null : skipped };
}

function search(store, opts = {}) {
  const t0 = Date.now();
  const raw = String(opts.q || '').trim();
  // 不设最小长度：一个字、一个表情都是弹幕，「哈」和「😂」同样该能搜到
  const exact = keyOf(raw);
  if (!exact) return { ok: false, error: '请输入关键词', rows: [], total: 0 };

  const limit = Math.min(Number(opts.limit) || 200, 1000);
  // offset 只作用于第一段（精确/同义）行；共现第二路仍从第一页取，和旧行为一致。
  const offset = Math.max(0, Number(opts.offset) || 0);
  const rid = opts.rid ? Number(opts.rid) : null;
  const from = opts.from ? Number(opts.from) : null;
  const to = opts.to ? Number(opts.to) : null;
  const useSynonym = opts.synonym !== false;
  const useCooccur = opts.cooccur !== false;
  // S4：默认走索引；只有显式 DANMU_FTS=0 才回退旧 instr（对拍/应急）。
  // 索引未就绪或 query 切不出 bigram（标点/emoji/单字）时仍自动回退。
  const ftsPhrase =
    process.env.DANMU_FTS !== '0' && store._ftsReady && fts.hasToken(exact)
      ? fts.phrase(exact)
      : '';
  const useFts = !!ftsPhrase;
  const ph = (name, started) => {
    const ms = Date.now() - started;
    if (ms >= 20 && opts.log) opts.log(`[检索] ${name} ${ms}ms`);
    return ms;
  };

  const cacheKey = [
    store.path || '',
    raw,
    limit,
    offset,
    rid || 0,
    from || 0,
    to || 0,
    useSynonym ? 1 : 0,
    useCooccur ? 1 : 0,
    JSON.stringify(opts.lexiconExtra || null),
    useFts ? 'fts' : 'instr',
  ].join('|');
  const cached = SEARCH_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL) {
    return { ...cached.value, cached: true, took: 0 };
  }

  const synWords = useSynonym ? lexicon.synonymsOf(raw, opts.lexiconExtra) : [];
  const syn = synWords.map((w) => ({ word: w, norm: normalize(w) })).filter((s) => s.norm && s.norm !== exact);

  const terms = [exact, ...syn.map((s) => s.norm)];
  const rowsLimit = Math.min(Math.max(limit * 2, 400), 1200);
  // 物化是检索的主成本（实测暖 2.4s、冷更久），单独记一行，出问题能看出是它还是别段。
  const buildHitsTimed = (ts, opts2 = {}) => {
    const t = process.hrtime.bigint();
    // 精确/同义/共现全部拼成一条 FTS OR 表达式；任何一个词 tokenless 就整条回退 instr。
    const match = useFts ? fts.matchExpr(ts) : '';
    const built = store.buildHits(ts, {
      rid,
      from,
      to,
      ftsMatch: match || null,
      append: !!opts2.append,
    });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    if (opts.log) opts.log(`[检索] buildHits ${ms.toFixed(0)}ms n=${built.n} terms=${ts.length}`);
    return built;
  };
  // v2：精确+同义的命中先物化成 hits1，第一段行也从临时表取，不再沿 idx_msg_cst 回表。
  // 建表失败或超上限就退回原 SQL；回退路径完整保留。
  let v2 = false;
  let built1N = 0;
  let rows;
  // v2 只对稀有词有收益：高频词走原索引路径几十毫秒就够，白建一次物化表反而慢 1 秒以上。
  // 用最近 5 万条估密度（50k 里 <=150 次命中 ≈ 全库 <=0.3%），估不准时退回原路径更安全。
  const V2_MAX_SAMPLE = 12;
  let sampleHits = Infinity;
  if (!useFts) {
    try {
      sampleHits = store.countSample([exact, ...syn.map((s) => s.norm)], { n: 4000 });
    } catch { /* 估算失败就按高频处理 */ }
  }
  try {
    // FTS 路径不看密度：高频词恰恰是旧路径最慢的场景（为本场 76,218），
    // 只要没超过 cap 就物化；超了 built1.truncated 会让下面回退原 SQL。
    const built1 =
      useFts || sampleHits <= V2_MAX_SAMPLE
        ? buildHitsTimed([exact, ...syn.map((s) => s.norm)])
        : null;
    built1N = built1 ? built1.n : 0;
    if (built1 && !built1.truncated) {
      const tRows = Date.now();
      rows = store.searchHits({ limit: rowsLimit, offset });
      ph('searchHits1', tRows);
      v2 = true;
    }
  } catch (err) {
    opts.log && opts.log(`[检索] 精确/同义物化失败，回退原 SQL：${err.message}`);
    store.dropHits();
  }
  if (!v2) {
    const tRows = Date.now();
    rows = store.searchMessages(terms, { rid, from, to, limit: rowsLimit, offset });
    ph('searchMessages', tRows);
  }

  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const ntxt = keyOf(r.txt);
    const reason = reasonOf(ntxt, exact, syn);
    seen.add(r.id);
    out.push({ ...r, reason: reason.label, reasonType: reason.type });
  }

  let cooccur = [];
  let cooccurNote = null;
  // 挖掘失败时结果只剩精确/同义命中；这种降级结果不能进缓存（否则 10 分钟内一直是残缺的）。
  let degraded = false;
  if (useCooccur && out.length >= 5) {
    try {
      const tMine = Date.now();
      const mined = mineCooccurrence(store, out, terms, opts.log, {
        terms: [exact, ...syn.map((s) => s.norm)],
        from,
        to,
        useHits: v2,
      });
      ph('mineCooccurrence', tMine);
      cooccur = mined.terms;
      if (!cooccur.length && mined.skipped) {
        cooccurNote =
          mined.skipped === 'corpus_too_short' ? COPY.SEARCH.cooccurShort : COPY.SEARCH.cooccurFew;
      }
    } catch (err) {
      degraded = true;
      opts.log && opts.log(`共现分析失败：${err.message}`);
    }
  } else if (useCooccur) {
    cooccurNote = COPY.SEARCH.cooccurTooFewHits;
  }

  const synTerms = syn.map((s) => s.norm).filter(Boolean);
  let coocTerms = cooccur.map((c) => c.term);
  let allTerms = [exact, ...synTerms, ...coocTerms];
  // v2 已经把「精确+同义」物化成 hits1；共现词挖出来后要按 allTerms 重新物化一次，
  // 计数、分组和第二段行都从新的临时表读（hits2）。建不出来就整条回退到原 SQL。
  let hits = false;
  const dropped = [];
  if (v2 && cooccur.length) {
    // 窗口计数（win）最多只有「15 个样本 × 400 行」，拿它和 5000/cap 比永远撞不到；
    // 高频/占比闸门必须用全库真实命中数。只走 FTS 倒排索引，不扫 messages；
    // FTS 不可用（无表/未建完/词切不出 token）时退回窗口计数，闸门不生效但不会拖慢检索。
    const realCounts =
      typeof store.countTermsFts === 'function' ? store.countTermsFts(coocTerms, { rid, from, to }) : null;
    const countByTerm = new Map((realCounts || []).map((r) => [r.term, Number(r.n) || 0]));
    const counted = realCounts
      ? cooccur.map((c) => ({ ...c, count: countByTerm.get(c.term) || 0 }))
      : cooccur;
    const sumCooc = counted.reduce((a, c) => a + Number(c.count || 0), 0);
    const tooBig = counted.filter((c) => Number(c.count) > COOC_MAX_HITS);
    let sumAll = built1N + sumCooc;
    let sumTooBig = tooBig.reduce((a, c) => a + Number(c.count || 0), 0);
    let overCap = sumAll > SEARCH_HITS_CAP;
    let bigShare = sumAll > 0 ? sumTooBig / sumAll : 0;
    // FTS OR 并集去重：多个词落在同一行只算一次；分母用全部词（精确+同义+共现）的并集，
    // 分子用 tooBig 词的并集。索引不可用/不完整或 OR 计数失败时保持上面的近似算法。
    if (realCounts && typeof store.countFtsUnion === 'function') {
      const unionAll = store.countFtsUnion(allTerms, { rid, from, to });
      const unionTooBig =
        unionAll != null && tooBig.length
          ? store.countFtsUnion(
              tooBig.map((c) => c.term),
              { rid, from, to }
            )
          : unionAll != null
            ? 0
            : null;
      if (unionAll != null && (tooBig.length === 0 || unionTooBig != null)) {
        sumAll = unionAll;
        if (tooBig.length) sumTooBig = unionTooBig;
        overCap = sumAll > SEARCH_HITS_CAP;
        bigShare = sumAll > 0 ? sumTooBig / sumAll : 0;
      }
    }
    if (tooBig.length && (overCap || bigShare > COOC_MAX_SHARE)) {
      opts.log &&
        opts.log(
          overCap
            ? `[检索] 命中超过上限，尝试剔除高频共现词：${raw}`
            : `[检索] 高频共现词占比 ${(bigShare * 100).toFixed(1)}%，尝试剔除：${raw}`
        );
      const dropSet = new Set(tooBig.map((c) => c.term));
      for (const c of tooBig) dropped.push({ term: c.term, n: Number(c.count) });
      coocTerms = coocTerms.filter((term) => !dropSet.has(term));
      cooccur = cooccur.filter((c) => !dropSet.has(c.term));
      allTerms = [exact, ...synTerms, ...coocTerms];
      opts.log &&
        opts.log(
          `[检索] 剔除高频强相关词 ${dropped.length} 个：${dropped.map((d) => `${d.term}(${d.n})`).join(', ')}`
        );
      if (!cooccurNote) cooccurNote = fill(COPY.SEARCH.cooccurDropped, { n: dropped.length });
    }
  }
  if (v2 && !cooccur.length) {
    hits = true; // hits1 的 WHERE 恰好就是 exact+同义，直接复用
  } else {
    // v2：共现词只增量并进 hits1，避免把 76k 条精确/同义命中重新物化一遍。
    if (v2 && cooccur.length) {
      try {
        const appended = buildHitsTimed(coocTerms, { append: true });
        opts.log &&
          opts.log(
            `[检索] append 新增=${appended.n - built1N} 总=${appended.n} truncated=${appended.truncated}`
          );
        if (!appended.truncated) hits = true;
      } catch (err) {
        opts.log && opts.log(`[检索] 共现增量物化失败，回退全量：${err.message}`);
      }
    }
    if (!hits) {
      try {
        let built = buildHitsTimed(allTerms);
        if (built.truncated) {
          opts.log && opts.log(`[检索] 命中超过上限，尝试剔除高频共现词：${raw}`);
          // 两轮：第一轮剔掉所有 > COOC_MAX_HITS 的，第二轮再剔剩下最大的一个。
          for (let pass = 0; pass < 2 && !hits && coocTerms.length; pass++) {
            const detail = store.countTerms(coocTerms, { rid, from, to });
            const sorted = detail.slice().sort((a, b) => b.n - a.n);
            const drop = pass === 0 ? sorted.filter((d) => d.n > COOC_MAX_HITS) : sorted.slice(0, 1);
            if (!drop.length) break;
            const dropSet = new Set(drop.map((d) => d.term));
            for (const d of drop) dropped.push(d);
            coocTerms = coocTerms.filter((term) => !dropSet.has(term));
            const kept = new Set(coocTerms);
            cooccur = cooccur.filter((c) => kept.has(c.term));
            allTerms = [exact, ...synTerms, ...coocTerms];
            built = buildHitsTimed(allTerms);
            if (!built.truncated) hits = true;
          }
        } else {
          hits = true;
        }
        if (!hits) {
          opts.log && opts.log(`[检索] 剔除后仍超过上限，回退精确路径：${raw}`);
        } else if (dropped.length) {
          opts.log &&
            opts.log(
              `[检索] 剔除高频强相关词 ${dropped.length} 个：${dropped.map((d) => `${d.term}(${d.n})`).join(', ')}`
            );
          if (!cooccurNote) cooccurNote = fill(COPY.SEARCH.cooccurDropped, { n: dropped.length });
        }
      } catch (err) {
        opts.log && opts.log(`[检索] 命中物化失败，回退精确路径：${err.message}`);
      }
    }
  }

  // v2 的第一段行只含精确+同义；allTerms 物化失败时必须整条退回原 SQL 重取，
  // 否则共现那一路会漏行，计数和页面就不是同一批命中。
  if (v2 && !hits) {
    store.dropHits();
    out.length = 0;
    seen.clear();
    const r1 = store.searchMessages(terms, { rid, from, to, limit: rowsLimit, offset });
    for (const r of r1) {
      const ntxt = keyOf(r.txt);
      const reason = reasonOf(ntxt, exact, syn);
      seen.add(r.id);
      out.push({ ...r, reason: reason.label, reasonType: reason.type });
    }
  }

  if (cooccur.length) {
    // 剔除掉的高频词不再参与第二段：否则页面会出现计数里没有的「强相关」行
    // （例：相关=3，却显示 48 条 niko/没事 的行）。
    const tExtra = Date.now();
    const extra = hits
      ? store.searchHits({ limit: Math.min(limit, 600), offset: 0 })
      : store.searchMessages(coocTerms, { rid, from, to, limit: Math.min(limit, 600) });
    ph('searchHits2', tExtra);
    for (const r of extra) {
      if (seen.has(r.id)) continue;
      const ntxt = keyOf(r.txt);
      const hit = cooccur.find((c) => ntxt.includes(c.term));
      if (!hit) continue;
      seen.add(r.id);
      out.push({
        ...r,
        reason: `强相关：${hit.term}（lift ${hit.lift.toFixed(1)}）`,
        reasonType: 'cooccur',
      });
    }
  }

  out.sort((a, b) => b.cst - a.cst);

  let counts;
  let groups;
  try {
    const tCounts = Date.now();
    if (hits) {
      // 计数和分组共用一次 hits 扫描：计数按所有 kind，分组只对 chat 归并。
      const cg = store.groupByTerms(allTerms, {
        rid,
        from,
        to,
        limit: Math.min(limit, 200),
        hits,
        counts: { exact, synonyms: synTerms, cooccur: coocTerms },
      });
      counts = cg.counts;
      groups = cg.groups.map((g) => {
        const ntxt = keyOf(g.txt);
        const direct = ntxt.includes(exact) || syn.some((s) => s.norm && ntxt.includes(s.norm));
        if (direct) {
          const reason = reasonOf(ntxt, exact, syn);
          return { ...g, reason: reason.label, reasonType: reason.type };
        }
        const hit = coocTerms.find((t) => ntxt.includes(t));
        return hit
          ? { ...g, reason: `强相关：${hit}`, reasonType: 'cooccur' }
          : { ...g, reason: '精确命中', reasonType: 'exact' };
      });
      ph('countAndGroups', tCounts);
    } else {
      counts = store.countSearchTerms({
        exact,
        synonyms: synTerms,
        cooccur: coocTerms,
        rid,
        from,
        to,
        hits,
      });
      ph('countSearchTerms', tCounts);

      const tGroups = Date.now();
      groups = store
        .groupByTerms(allTerms, { rid, from, to, limit: Math.min(limit, 200), hits })
        .map((g) => {
          const ntxt = keyOf(g.txt);
          const direct = ntxt.includes(exact) || syn.some((s) => s.norm && ntxt.includes(s.norm));
          if (direct) {
            const reason = reasonOf(ntxt, exact, syn);
            return { ...g, reason: reason.label, reasonType: reason.type };
          }
          const hit = coocTerms.find((t) => ntxt.includes(t));
          return hit
            ? { ...g, reason: `强相关：${hit}`, reasonType: 'cooccur' }
            : { ...g, reason: '精确命中', reasonType: 'exact' };
        });
      ph('groupByTerms', tGroups);
    }
  } finally {
    // 临时表必须清：同一连接上残留会让下一次检索读到上一次的命中。
    store.dropHits();
  }
    const total = counts.exact + counts.synonym + counts.cooccur;

  const result = {
    ok: true,
    query: raw,
    terms: [raw, ...syn.map((s) => s.word)],
    cooccurTerms: cooccur.map((c) => ({ term: c.term, lift: Number(c.lift.toFixed(2)), count: c.count })),
    cooccurNote,
    ...(degraded ? { degraded: true } : {}),
    counts,
    total,
    groups,
    shown: Math.min(out.length, limit),
    truncated: out.length > limit || total > out.length,
    took: Date.now() - t0,
    rows: out.slice(0, limit).map((r) => ({
      id: r.id,
      rid: r.rid,
      room: r.room_name,
      uid: r.uid,
      nn: r.nn,
      txt: r.txt,
      stem: stem(r.txt),
      cst: r.cst,
      level: r.level,
      badge: r.bnn ? `${r.bnn}${r.bl ? ' ' + r.bl : ''}` : '',
      source: r.source || 'live',
      reason: r.reason,
      reasonType: r.reasonType,
    })),
  };
  if (!degraded) {
    if (SEARCH_CACHE.size >= SEARCH_CACHE_MAX) {
      SEARCH_CACHE.delete(SEARCH_CACHE.keys().next().value);
    }
    SEARCH_CACHE.set(cacheKey, { at: Date.now(), value: result });
  }
  return result;
}

// ---------------------------------------------------------------- 关键词推荐

/**
 * 房间高频词：按「独立成段的片段」计数，不做 bigram（否则会切出「是明」「会胖」这种碎词）。
 *
 * 处理弹幕潮的方式是「剔除潮本身的说法」，而不是丢掉潮窗口里的行：
 * 一场抽奖口令能刷几千条，若整段跳过，2 小时窗口里可能剩不下几条正常弹幕
 * （实测 6657 房间 8000 条里 92% 落在潮窗口内）。所以这里照常统计，
 * 只把命中潮说法的词从结果里摘掉——「我选择」「为本场」这类模板碎片也就一起没了。
 */
function keywords(store, opts = {}) {
  const { rid, from = 0, to = Date.now(), limit = 10, sampleLimit = 8000 } = opts;
  const rows = store.chatRows({ rid, from, to, limit: sampleLimit });
  if (!rows.length) return { ok: true, terms: [], sample: 0, floodTerms: 0 };

  const floodCache = new Map();
  const floodPhrases = (r) => {
    if (!floodCache.has(r)) {
      let list = [];
      try {
        list = store
          .floodRanges(r, from, to)
          .map((f) => normalize(f.phrase || ''))
          .filter((s) => s.length >= 2);
      } catch {
        list = [];
      }
      floodCache.set(r, list);
    }
    return floodCache.get(r);
  };
  const isFloodTerm = (term, ridOfRow) =>
    floodPhrases(ridOfRow).some((p) => p.includes(term));

  const counts = new Map();
  for (const row of rows) {
    const seen = new Set();
    for (const seg of segmentsOf(row.txt)) {
      const s = seg.trim();
      if (s.length < 2 || s.length > 12) continue;
      if (STOP_TERMS.has(s)) continue;
      if (/^[\d.\s]+$/.test(s)) continue;
      if (/^[a-z0-9]+$/.test(s) && s.length < 3) continue;
      const key = normalize(s);
      if (!key || key.length < 2) continue;
      if (seen.has(key)) continue; // 同一条里复读只算一次
      seen.add(key);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }

  // 潮说法命中的词直接摘掉。注意复杂度：按「候选词 × 潮说法」比，不能按「消息 × 候选词」，
  // 后者在 8000 条 × 数千候选词时是千万级字符串查找，会直接把接口拖死。
  const ridSet = new Set(rows.map((r) => r.rid));
  const phrases = [];
  for (const r of ridSet) phrases.push(...floodPhrases(r));
  const flooded = new Set();
  for (const k of counts.keys()) {
    if (phrases.some((p) => p.includes(k))) flooded.add(k);
  }

  // 近似变体合并：同长度只差一个字（胖哥两 / 胖哥俩）当作同一个词，取高频写法
  const merged = [];
  for (const [term, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    if (flooded.has(term)) continue;
    const hit = merged.find((m) => nearDup(m.term, term));
    if (hit) hit.n += n;
    else merged.push({ term, n });
  }

  const terms = merged
    .sort((a, b) => b.n - a.n || a.term.localeCompare(b.term))
    .filter((t) => t.n >= 2)
    .slice(0, Math.max(Number(limit) || 10, 1));

  return { ok: true, terms, sample: rows.length, floodTerms: flooded.size };
}

/** 两个词是否「只差一个字」：等长允许 1 处替换，长度差 1 允许 1 处增删 */
function nearDup(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    let diff = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
    return diff <= 1;
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let skipped = 0;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) {
      i++;
      j++;
    } else {
      skipped++;
      j++;
      if (skipped > 1) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------- 画像

const AD = lexicon.AD_WORDS.map((w) => w.toLowerCase());
const AGG = lexicon.AGGRESSIVE_WORDS.map((w) => w.toLowerCase());
const RHYTHM = lexicon.RHYTHM_WORDS.map((w) => w.toLowerCase());
const CAMP = lexicon.CAMP_WORDS.map((w) => w.toLowerCase());
const TAUNT = lexicon.TAUNT_MARK.map((w) => w.toLowerCase());

function countHits(msgs, words) {
  const hits = [];
  for (const m of msgs) {
    const low = String(m.txt).toLowerCase();
    if (words.some((w) => low.includes(w))) hits.push(m);
  }
  return hits;
}

/**
 * 节奏发言：骂人是一类，拱火是另一类，画像里都归到「对立倾向」，但分开计数。
 *
 * - 直接骂人：命中 AGGRESSIVE_WORDS。
 * - 节奏词：「急了」「串子」「反串」「乐子」这类，命中也算。
 * - 单独一个「急」只有在短语里才算（「你急」「就急」「急啥」），
 *   否则「着急」「紧急」「急死」会误伤；短句里的裸「急」同样按节奏算。
 * - 阵营词（龙美/鹰美/美圣贤/精冰/粉蜂…）**只在同句带挑事语气时**才算：
 *   「我是龙美」是立场，不是对立；「龙美急了」才是。
 */
const BARE_JI = /(^|[^\p{L}])(急)([^\p{L}]|$)/u;
const JI_PHRASE = /(你急|就急|急啥|急什么|急了吧|急死你|别急|急了)/;

function isRhythm(txt) {
  const t = String(txt || '').toLowerCase();
  if (!t) return false;
  if (RHYTHM.some((w) => t.includes(w))) return true;
  if (JI_PHRASE.test(t)) return true;
  if (t.length <= 8 && BARE_JI.test(t)) return true;
  if (CAMP.some((w) => t.includes(w)) && TAUNT.some((w) => t.includes(w))) return true;
  return false;
}

function profile(store, uid, opts = {}) {
  const id = String(uid || '').trim();
  if (!id) return { ok: false, error: '缺少用户 id' };

  const totals = store.userTotals(id);
  let agg = null;
  let aggImpl = 'sql';
  try {
    agg = store.userProfileAgg(id);
  } catch {
    agg = null;
  }
  if (!agg) {
    agg = profileAggFromRows(store.userProfileRows(id));
    aggImpl = 'node-fallback';
  }
  const total = Number(agg.n) || 0;
  if (!total) return { ok: false, error: '本地没有该用户的弹幕记录', empty: true };

  // 最近 2,000 条文本样本（倒序）。recent 50 / sample 20 都从这份切，避免三次扫表。
  const recentRows = store.userRecent(id, PROFILE_TEXT_SAMPLE);
  if (!recentRows.length) return { ok: false, error: '本地没有该用户的弹幕记录', empty: true };
  // 文本指标和 intervalCv 需要时间正序；recent 列表保持倒序。
  const msgs = recentRows.slice().reverse();
  const sampleN = msgs.length;
  const recentMsgs = recentRows.slice(0, PROFILE_RECENT);
  const sampleMsgs = recentRows.slice(0, PROFILE_SAMPLE).reverse();
  const nameHistory = store.userNames(id, 12).map((r) => ({
    nn: String(r.nn || ''),
    n: Number(r.n) || 0,
    first: Number(r.first) || 0,
    last: Number(r.last) || 0,
  }));
  const currentName = store.latestName(id) || (nameHistory[0] && nameHistory[0].nn) || '';

  const rooms = store.userRoomBreakdown(id);
  const badges = store.userBadges(id);
  const topTexts = store.userTopTexts(id);
  const gifts = store.userGifts(id);

  const days = Number(totals.days) || 1;
  const spanDays = Math.max(1, Math.round((Number(totals.last) - Number(totals.first)) / 86400000) + 1);
  const perDay = total / Math.max(1, days);

  const hourly = new Array(24).fill(0);
  const textCount = new Map();
  let entSum = 0;
  for (const m of msgs) {
    const d = new Date(Number(m.cst));
    hourly[d.getHours()]++;
    entSum += entropy(normalize(m.txt));
    const k = normalize(m.txt);
    textCount.set(k, (textCount.get(k) || 0) + 1);
  }
  const avgLen = agg.lenSum / total;
  const uniqueRatio = agg.uniq / total;
  const repeatRatio = 1 - uniqueRatio;
  const shortRatio = agg.shortN / total;
  const nightN = agg.nightN;
  const nightRatio = nightN / total;
  const avgEnt = sampleN ? entSum / sampleN : 0;

  // 画像图要的是「全量」：上面的 hourly 只覆盖最近 2,000 条文本样本，别拿它冒充全量。
  const hourlyAll = new Array(24).fill(0);
  for (const row of store.userHourly(id)) {
    const h = Number(row.h);
    if (h >= 0 && h < 24) hourlyAll[h] = Number(row.n) || 0;
  }

  const roomsCount = Number(totals.rooms) || rooms.length;
  const topRoomShare = rooms.length ? Number(rooms[0].n) / total : 0;
  const hhi = rooms.reduce((s, r) => s + Math.pow(Number(r.n) / total, 2), 0);

  // 采集缺口：断线期间的数据永久丢失，那段时间的「安静」不是用户不发言。
  // 所以有效采集时长要从跨度里扣掉缺口，频率类指标才有正确的分母。
  const cov = store.coverage({
    from: Number(totals.first),
    to: Number(totals.last),
    // userTotals 只统计 kind='chat'；显式给 chat* 字段，别依赖 coverage 的旧字段兜底。
    known: { chatFirst: totals.first, chatLast: totals.last, chatTotal: totals.total },
  });
  const effectiveHours = cov.effectiveMs / 3600000;
  const gapMinutes = Math.round(cov.gapMs / 60000);

  // 发言间隔规律性（机器人常见匀速发言）
  let cv = 1;
  if (msgs.length >= 8) {
    const diffs = [];
    for (let i = 1; i < msgs.length; i++) {
      const d = Number(msgs[i].cst) - Number(msgs[i - 1].cst);
      if (d > 0 && d < 3600000) diffs.push(d);
    }
    if (diffs.length >= 5) {
      const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length;
      const sd = Math.sqrt(diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / diffs.length);
      cv = mean ? sd / mean : 1;
    }
  }

  const adMsgs = countHits(msgs, AD);
  const directMsgs = countHits(msgs, AGG);
  const rhythmMsgs = msgs.filter((m) => !directMsgs.includes(m) && isRhythm(m.txt));
  const aggMsgs = directMsgs.concat(rhythmMsgs);
  const lotteryMsgs = msgs.filter((m) => /抽奖|白嫖|中奖|欧皇|非酋|福利/.test(m.txt));
  const adRatio = adMsgs.length / sampleN;
  const aggRatio = directMsgs.length / sampleN;
  const rhythmRatio = rhythmMsgs.length / sampleN;

  const topBadge = badges[0];
  const badgeMatch = topBadge && rooms[0] && Number(topBadge.brid) === Number(rooms[0].rid);

  const scores = {
    activity: Math.round(clamp(15 * Math.log2(perDay + 1) + 20 * Math.min(1, days / 20))),
    loyalty: Math.round(clamp(100 * (0.55 * topRoomShare + 0.25 * (badgeMatch ? 1 : 0) + 0.2 * Math.min(1, spanDays / 30)))),
    diversity: Math.round(clamp(100 * (0.55 * Math.min(1, roomsCount / 6) + 0.45 * uniqueRatio))),
    // 骂人满格、拱火半格；文本比例用样本分母，样本太少时向 0 收缩。
    aggression: Math.round(clamp((aggRatio * 900 + rhythmRatio * 450) * Math.min(1, sampleN / 20))),
    bot: Math.round(clamp(100 * (0.4 * repeatRatio + 0.22 * shortRatio + 0.22 * (1 - Math.min(1, avgEnt / 3)) + 0.16 * (1 - Math.min(1, cv))))),
    spend: Math.round(clamp(gifts > 0 ? 25 + 12 * Math.log2(gifts + 1) : 0)),
  };

  const topics = store.userTopics(id).map((t) => ({
    key: t.topic || 'chat',
    name: COPY.TOPIC[t.topic || 'chat'] || t.topic,
    n: Number(t.n),
    share: Number((Number(t.n) / total).toFixed(3)),
  }));
  const flood = store.userFloodShare(id);

  const labels = [];
  const add = (key, desc, weight, evidence) =>
    labels.push({
      key,
      label: COPY.LABEL[key] || key,
      desc,
      weight: Math.round(weight),
      evidence: evidence.slice(0, 3).map((m) => ({ txt: m.txt, nn: m.nn, cst: m.cst, rid: m.rid })),
    });

  if (total < 30) add('thin', fill(COPY.NOTE.thin, { n: 30 }), 30, msgs.slice(-3));
  if (topRoomShare >= 0.6 && total >= 30)
    add('loyal', `在「${rooms[0].room_name || rooms[0].rid}」发言占 ${pct(topRoomShare)}%`, topRoomShare * 100, msgs.slice(-3));
  if (roomsCount >= 5 && topRoomShare < 0.45)
    add('roam', fill(T.spread, { n: roomsCount }), 70, msgs.slice(-3));
  if (repeatRatio >= 0.5 && total >= 20 && scores.aggression < 50)
    add('repeat', fill(T.repeat, { n: Math.round(total * repeatRatio), pct: pct(repeatRatio) }), repeatRatio * 100,
      msgs.filter((m) => (textCount.get(normalize(m.txt)) || 0) > 1).slice(-3));
  if (scores.aggression >= 35) add('toxic', fill(T.fight, { n: aggMsgs.length }), scores.aggression, aggMsgs);
  if (adMsgs.length >= 2 && adRatio >= 0.02) add('ad', fill(T.ad, { n: adMsgs.length }), Math.min(100, adMsgs.length * 12), adMsgs);
  if (lotteryMsgs.length >= 3) add('lotto', fill(T.topTopic, { cat: COPY.TOPIC.event, n: lotteryMsgs.length }), Math.min(100, lotteryMsgs.length * 8), lotteryMsgs);
  if (nightRatio >= 0.35 && total >= 20)
    add('night', fill(T.night, { n: nightN }), nightRatio * 100, msgs.filter((m) => new Date(Number(m.cst)).getHours() < 6).slice(-3));
  if (perDay >= 20) add('talker', `活跃日均 ${perDay.toFixed(1)} 条`, Math.min(100, perDay), msgs.slice(-3));
  if (perDay < 2 && days >= 3) add('lurk', `活跃日均仅 ${perDay.toFixed(1)} 条`, 60, msgs.slice(-3));
  if (scores.bot >= 65)
    add('bot', fill(T.lure, { n: avgLen.toFixed(1), pct: pct(shortRatio) }), scores.bot, msgs.slice(-3));

  return {
    ok: true,
    uid: id,
    currentName,
    nameHistory,
    names: [currentName, ...nameHistory.map((x) => x.nn).filter((nn) => nn && nn !== currentName)]
      .filter(Boolean)
      .slice(0, 5),
    range: { first: Number(totals.first), last: Number(totals.last), spanDays, days },
    total,
    stats: {
      perDay: Number(perDay.toFixed(2)),
      avgLen: Number(avgLen.toFixed(1)),
      uniqueRatio: Number(uniqueRatio.toFixed(3)),
      repeatRatio: Number(repeatRatio.toFixed(3)),
      shortRatio: Number(shortRatio.toFixed(3)),
      nightRatio: Number(nightRatio.toFixed(3)),
      rooms: roomsCount,
      hhi: Number(hhi.toFixed(3)),
      gifts,
      maxLevel: Number(totals.max_level) || 0,
      intervalCv: Number(cv.toFixed(2)),
      basis: {
        kind: 'chat',
        sampleN,
        sampleMode: 'recent',
        impl: aggImpl,
        full: ['total', 'avgLen', 'shortRatio', 'nightRatio', 'uniqueRatio', 'repeatRatio', 'rooms'],
      },
    },
    coverage: {
      spanHours: Number((cov.spanMs / 3600000).toFixed(2)),
      effectiveHours: Number(effectiveHours.toFixed(2)),
      gapCount: cov.gapCount,
      gapMinutes,
      downtimeCount: cov.downtimeCount || 0,
      downtimeMinutes: Math.round((cov.downtimeMs || 0) / 60000),
      partial: cov.gapCount > 0,
    },
    scores,
    labels: labels.sort((a, b) => b.weight - a.weight),
    sources: {
      live: msgs.filter((m) => m.source !== 'vod' && m.source !== 'import').length,
      vod: msgs.filter((m) => m.source === 'vod').length,
      import: msgs.filter((m) => m.source === 'import').length,
    },
    rooms: rooms.map((r) => ({ rid: r.rid, name: r.room_name, n: Number(r.n), share: Number((Number(r.n) / total).toFixed(3)) })),
    badges: badges.map((b) => ({ name: b.bnn, level: b.bl, rid: b.brid, n: Number(b.n) })),
    hourly,
    hourlyAll,
    topics,
    flood: { total: flood.total, inFlood: flood.inFlood, share: Number((flood.share || 0).toFixed(3)) },
    // 对立倾向拆开给：直接骂人多少条、拱火带节奏多少条，避免把「龙美」这类
    // 阵营标签本身当成攻击
    hostility: {
      direct: directMsgs.length,
      rhythm: rhythmMsgs.length,
      total: aggMsgs.length,
      // 明细：点开就能看到具体是哪几句，按时间倒序，最多 500 条
      rows: aggMsgs
        .slice()
        .sort((a, b) => b.cst - a.cst)
        .slice(0, 500)
        .map((m) => ({
          txt: m.txt,
          cst: m.cst,
          rid: m.rid,
          room: m.room_name,
          kind: directMsgs.includes(m) ? 'direct' : 'rhythm',
        })),
    },
    topTexts: topTexts.map((t) => ({ txt: t.txt, n: Number(t.n) })),
    // 「最近 50 条」和「最近 20 条发言」是两回事：前者给用户页的明细列表用
    recent: recentMsgs.map((m) => ({
      txt: m.txt,
      cst: m.cst,
      room: m.room_name,
      rid: m.rid,
      topic: m.topic || '',
      source: m.source || 'live',
    })),
    daily: store.userDaily(uid, { days: 30 }),
    sample: sampleMsgs.map((m) => ({ txt: m.txt, cst: m.cst, room: m.room_name })),
  };
}

/**
 * 带缓存的画像读取。默认 60 秒内同一 uid 直接复用；fresh=true 强制重算。
 * 只缓存成功结果；错误不缓存，避免把「刚导入还没数据」钉住一分钟。
 */
function profileCached(store, uid, opts = {}) {
  const id = String(uid || '').trim();
  if (!id) return { ok: false, error: '缺少用户 id' };
  if (!opts.fresh) {
    const hit = PROFILE_CACHE.get(id);
    if (hit && Date.now() - hit.at < PROFILE_CACHE_TTL) return hit.value;
    if (hit) PROFILE_CACHE.delete(id);
  }
  const value = profile(store, id, opts);
  if (value && value.ok) {
    if (PROFILE_CACHE.size >= PROFILE_CACHE_MAX) {
      PROFILE_CACHE.delete(PROFILE_CACHE.keys().next().value);
    }
    PROFILE_CACHE.set(id, { at: Date.now(), value });
  }
  return value;
}

/** 导入/清理后让检索与画像缓存同时失效，避免读旧结果。 */
function clearCaches() {
  SEARCH_CACHE.clear();
  PROFILE_CACHE.clear();
}

module.exports = { search, profile, profileCached, clearCaches, keywords };
