'use strict';

/**
 * 稳定事实沉淀：搜到并带出处回答过的内容，短时间内在同话题上复用，避免重复花钱。
 *
 * 只存「话题 + 回答片段（≤600 字）+ 时间」，按 dataDir 落到 data/search-facts.json；
 * 新鲜度要求 strict 的查询不复用（价格/今天新闻必须现查）。
 */

const fs = require('fs');
const path = require('path');

function fileOf(dataDir) {
  return dataDir ? path.join(dataDir, 'search-facts.json') : '';
}

/** 归一化话题 key：去掉时间词、客套与标点，只留话题。 */
function normKey(q) {
  return String(q || '')
    .toLowerCase()
    .replace(/(查一下|查一查|查查|查下|搜一下|搜一搜|搜搜|搜下|搜索一下|搜索|查询|帮我|请|一下|找一下|找找|看看)/g, '')
    .replace(/(今天|今日|目前|现在|当前|最新|最近|实时|请问|帮我|的|吗|呢|了)/g, '')
    .replace(/[\s，,。.!！?？;；:：、~～\-_/\\()（）"“”'‘’]/g, '');
}

function load(dataDir) {
  const f = fileOf(dataDir);
  if (!f) return [];
  try {
    const rows = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(rows) ? rows.filter((r) => r && r.key && r.text) : [];
  } catch { return []; }
}

function save(dataDir, rows) {
  const f = fileOf(dataDir);
  if (!f) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(rows, null, 1));
  } catch { /* ignore */ }
}

/**
 * 查同话题上次查到的事实。
 * @returns {{query:string, text:string, at:number}|null}
 */
function lookup(dataDir, query, { now = new Date(), ttlMs = 30 * 60000 } = {}) {
  if (!dataDir || !(ttlMs > 0)) return null;
  const key = normKey(query);
  if (!key) return null;
  const nowMs = now instanceof Date ? now.getTime() : (Number(now) || Date.now());
  const hit = load(dataDir)
    .filter((r) => r.key === key && nowMs - Number(r.at || 0) < ttlMs && nowMs >= Number(r.at || 0))
    .sort((a, b) => b.at - a.at)[0];
  if (!hit) return null;
  return { query: hit.query || query, text: hit.text, at: hit.at };
}

/** 记住一次带出处的回答片段（同 key 覆盖，最多保留 maxEntries 条）。 */
function remember(dataDir, { query, text, at = new Date(), maxChars = 600, maxEntries = 40 } = {}) {
  if (!dataDir) return false;
  const key = normKey(query);
  const body = String(text || '').trim();
  if (!key || !body) return false;
  const atMs = at instanceof Date ? at.getTime() : (Number(at) || Date.now());
  const rows = load(dataDir).filter((r) => r.key !== key);
  rows.push({ key, query: String(query || '').slice(0, 60), text: body.slice(0, Math.max(80, Number(maxChars) || 600)), at: atMs });
  save(dataDir, rows.slice(-Math.max(1, Number(maxEntries) || 40)));
  return true;
}

function clear(dataDir) {
  save(dataDir, []);
}

module.exports = { normKey, lookup, remember, clear };
