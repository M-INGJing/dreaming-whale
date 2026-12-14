'use strict';

/**
 * 联网搜索的记账：每日用量、冷却、引用率，持久化到 data/search-stats.json。
 *
 * 说明：通用网页搜索由 DeepSeek 官方托管执行（deepseek_web_search），客户端拿不到
 * 精确调用次数；这里按「我们发出一次联网核验指令 / 一次专用源查询」记 1 次，
 * 按约 5 元/千次估算费用。天气（open-meteo）与热榜免费，不计费用。
 */

const fs = require('fs');
const path = require('path');

const COST_PER_WEB_SEARCH_CNY = 0.005; // 约 5 元 / 千次
const MEM = new Map(); // dataDir||'' -> stats
const LAST_AT = new Map(); // cooldown key -> ts

function dayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function nowMsOf(now) {
  if (now instanceof Date) return now.getTime();
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}
function fileOf(dataDir) {
  return dataDir ? path.join(dataDir, 'search-stats.json') : '';
}
function empty() {
  return { days: {}, updatedAt: 0 };
}
function load(dataDir) {
  const k = dataDir || '';
  if (MEM.has(k)) return MEM.get(k);
  let data = empty();
  const f = fileOf(dataDir);
  if (f) {
    try {
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch { data = empty(); }
  }
  if (!data.days || typeof data.days !== 'object') data.days = {};
  MEM.set(k, data);
  return data;
}
function save(dataDir, data) {
  const f = fileOf(dataDir);
  if (!f) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    data.updatedAt = Date.now();
    fs.writeFileSync(f, JSON.stringify(data, null, 1));
  } catch { /* 记账失败不影响聊天 */ }
}
function dayOf(data, now) {
  const key = dayKey(now);
  if (!data.days[key]) {
    data.days[key] = {
      total: 0,
      decisions: { must: 0, auto: 0, never: 0 },
      kinds: {},
      outcomes: {},
      searches: 0,
      costCny: 0,
      citations: { need: 0, cited: 0, missed: 0 },
      queries: [],
    };
  }
  const day = data.days[key];
  if (!day.decisions) day.decisions = { must: 0, auto: 0, never: 0 };
  if (!day.kinds) day.kinds = {};
  if (!day.outcomes) day.outcomes = {};
  if (!day.citations) day.citations = { need: 0, cited: 0, missed: 0 };
  if (!Array.isArray(day.queries)) day.queries = [];
  return day;
}
function prune(data, now) {
  const keys = Object.keys(data.days).sort();
  const keep = new Set(keys.slice(-14));
  keep.add(dayKey(now));
  for (const k of keys) if (!keep.has(k)) delete data.days[k];
}
function normalizeQuery(q) {
  return String(q || '').toLowerCase().replace(/\s+/g, '').replace(/[，,。.!！?？;；:：、~～\-_/\\()（）"“”'‘’]/g, '');
}
function round(n) {
  return Math.round(Number(n || 0) * 10000) / 10000;
}

/**
 * 搜索前预算闸门：
 *  - 每日软上限：超了以后只放行「必搜」（must）；自动/路由的不再搜；
 *  - 同话题冷却：同一会话 + 同一话题在 cooldown 秒内不重复自动搜（must 不受限）。
 * @returns {{allow:boolean, reason:string, used:number, limit:number, key:string}}
 */
function budget({ dataDir, now = new Date(), must = false, scope = '', query = '', config = {} } = {}) {
  const data = load(dataDir);
  const day = dayOf(data, now);
  const rawLimit = Number(config.dailyLimit);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? rawLimit : 200;
  const over = limit > 0 && Number(day.searches || 0) >= limit;
  const key = normalizeQuery(`${scope}|${query}`);
  if (over && !must) return { allow: false, reason: 'daily_limit', used: day.searches, limit, key };
  const cooldown = Math.max(0, Number(config.perChatCooldownSec) || 0);
  if (!must && cooldown > 0 && key) {
    const at = Number(LAST_AT.get(key) || 0);
    if (at && (nowMsOf(now) - at) < cooldown * 1000) {
      return { allow: false, reason: 'cooldown', used: day.searches, limit, key };
    }
  }
  return { allow: true, reason: over ? 'over_limit_must' : 'ok', used: day.searches, limit, key };
}

/**
 * 记一次搜索决策。只有 outcome !== 'skipped' 且 plan.need 才计入用量。
 * @param {{dataDir?:string, now?:Date|number, plan?:object, outcome?:string}} args
 */
function record({ dataDir, now = new Date(), plan = {}, outcome = 'skipped', elapsedMs = 0, cooldownKey = '', cooldownSec = 0 } = {}) {
  try {
    const data = load(dataDir);
    const day = dayOf(data, now);
    const decision = ['must', 'auto', 'never'].includes(plan.decision) ? plan.decision : 'auto';
    const need = Boolean(plan.need);
    const kind = plan.kind || 'none';
    day.total += 1;
    day.decisions[decision] = (day.decisions[decision] || 0) + 1;
    day.outcomes[outcome] = (day.outcomes[outcome] || 0) + 1;
    if (need && outcome !== 'skipped') {
      if (outcome !== 'cached') {
        day.searches += 1;
        day.kinds[kind] = (day.kinds[kind] || 0) + 1;
        // 通用网页搜索按次估算费用；天气/热榜免费
        if (kind === 'web' && (outcome === 'planned' || outcome === 'ok')) {
          day.costCny = round((Number(day.costCny) || 0) + COST_PER_WEB_SEARCH_CNY);
        }
      }
      if (cooldownKey) LAST_AT.set(cooldownKey, nowMsOf(now));
      if (plan.query) {
        day.queries.push({ at: nowMsOf(now), q: String(plan.query).slice(0, 40), kind, outcome });
        if (day.queries.length > 30) day.queries = day.queries.slice(-30);
      }
    }
    prune(data, now);
    save(dataDir, data);
  } catch { /* 记账失败不影响搜索与聊天 */ }
}

/** 回复生成后补记：需要联网的回答有没有带出处/明说没查到。 */
function noteCitation({ dataDir, now = new Date(), need = false, cited = false, query = '' } = {}) {
  try {
    const data = load(dataDir);
    const day = dayOf(data, now);
    if (need) {
      day.citations.need += 1;
      if (cited) day.citations.cited += 1; else day.citations.missed += 1;
    }
    if (query) {
      day.queries.push({ at: nowMsOf(now), q: String(query).slice(0, 40), kind: 'citation', outcome: cited ? 'cited' : 'uncited' });
      if (day.queries.length > 30) day.queries = day.queries.slice(-30);
    }
    prune(data, now);
    save(dataDir, data);
  } catch { /* ignore */ }
}

/** 给调试/汇报用：最近 n 天的汇总。 */
function summary(dataDir, days = 7) {
  const data = load(dataDir);
  const keys = Object.keys(data.days || {}).sort().slice(-Math.max(1, Number(days) || 7));
  const out = { days: {}, totals: { total: 0, searches: 0, costCny: 0, citationsNeed: 0, citationsCited: 0 } };
  for (const k of keys) {
    const d = data.days[k];
    out.days[k] = d;
    out.totals.total += Number(d.total || 0);
    out.totals.searches += Number(d.searches || 0);
    out.totals.costCny = round(out.totals.costCny + Number(d.costCny || 0));
    out.totals.citationsNeed += Number((d.citations || {}).need || 0);
    out.totals.citationsCited += Number((d.citations || {}).cited || 0);
  }
  return out;
}

function reset() {
  MEM.clear();
  LAST_AT.clear();
}

module.exports = {
  COST_PER_WEB_SEARCH_CNY,
  dayKey,
  normalizeQuery,
  budget,
  record,
  noteCitation,
  summary,
  reset,
  _lastAt: LAST_AT,
};
