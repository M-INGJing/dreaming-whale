'use strict';

/**
 * 长期记忆回忆：从「更早以前的对话原文 + episode 摘要档案」里按话题翻出相关片段。
 *
 * 和 L2 事件检索（retrieval.selectEvents）互补：
 *   - 事件卡：一段聊天压成一条「标题 + 摘要」，适合想起“大概聊过什么”；
 *   - 原文回忆：回到 messages.jsonl 里找原话/日期/数字/细节（“你当时说橘猫叫什么来着”）；
 *   - episode 档案：episode 关闭时另存一份摘要（episodes.jsonl），原文被裁、事件被淘汰后仍能翻到。
 *
 * 约束：
 *   - 只看当前 chat：不跨会话、不读别人的卡；私聊/群聊都只翻本会话消息；
 *   - 图片/表情包/引用描述（长段画面描述）不参与回忆；纯寒暄、情绪不触发；
 *   - 输出有 token 上限（budgetTokens，由 budgetPlan 的 recall 分片给），超了就从最弱的开始丢。
 */

const { LIMITS, DAY_MS } = require('./constants');
const { tokens, overlap } = require('./retrieval');
const { estimateBudgetTokens } = require('./tokens');

// 明确的“想旧事”信号：出现这些词时放宽阈值，并允许只靠最近话题找
const CUE_WORDS = [
  '还记不记得', '记不记得', '还记得吗', '忘了吗', '还记得', '记得', '回忆',
  '你说过', '我说过', '说过', '提过', '聊过', '之前', '上次', '以前', '那次', '那天', '当时', '后来', '那时候',
  // 问旧事的常见问法（去掉这些之后剩下的话题词才是要翻的）
  '来着', '叫什么', '叫啥', '是什么', '是哪天', '什么时候', '几点', '哪年', '谁', '什么样',
];
// 纯寒暄 / 情绪：不翻旧账（避免“今天好累”把旧聊天翻出来）
const CHITCHAT = /^(?:在吗|在不在|你好|嗨|hi|hello|哈喽|早|早安|晚安|午安|吃了没|吃了吗|干嘛呢|在干嘛|在干啥|忙吗|睡了吗|好的|好吧|嗯+|哦+|谢谢|辛苦了|哈哈+|我想你了|想你了|抱抱|收到|知道了|今天好累啊?|好累啊?|烦死了?|难受|困了|睡觉了?|我先忙|地铁好挤|到家了)[\s!！~～。.？?]*$/i;
// 媒体描述（表情包/图片识别出来的长段画面描述）不进回忆
const MEDIA = /^(?:（对方发了|（引用|（对方发了一张|\[图片|\[表情|\[语音)|画面是：|画面内容描述|主体.*背景/;
// 容易记住的细节：命中时略加权
const IMPORTANT = /(记住|别忘了|生日|喜欢|讨厌|爱吃|过敏|名字|住在|老家|工作|上班|学校|专业|毕业|家人|妈妈|爸爸|朋友|答应|约定|计划|害怕|梦想|愿望|纪念日|时间|地点|地址|号码|电话)/;
// 查询清洗：先去掉这些词再分词（长词优先替换）
const STOP_WORDS = [
  '为什么', '是不是', '有没有', '可不可以', '能不能', '怎么样', '什么', '怎么', '为啥', '哪个', '哪些', '哪里', '哪儿',
  '那个', '这个', '一下', '我们', '你们', '他们', '自己', '今天', '明天', '昨天', '现在', '最近', '刚才', '时候',
  '真的', '感觉', '觉得', '有点', '好累', '累了', '开心', '难受', '无聊', '烦死', '晚安', '早安', '起床', '吃饭', '睡觉',
  '干嘛', '在干', '可以', '不能', '知道', '不知道', '告诉', '说说', '聊聊', '问问', '一个', '一些', '事情', '东西',
  '你', '我', '他', '她', '它', '们', '的', '了', '吗', '呢', '啊', '呀', '吧', '哦', '嗯', '哈', '啦', '嘛', '着', '过',
  '得', '地', '是', '在', '有', '就', '不', '也', '都', '还', '这', '那', '个', '和', '与', '跟', '把', '被', '给', '让',
  '说', '问', '聊', '提', '要', '会', '能', '很', '太', '真', '才', '又', '再', '只', '更', '最', '别', '没', '好',
  '去', '来', '到', '对', '想', '请', '帮', '帮我', '那', '哪',
].sort((a, b) => b.length - a.length);

function clip(value, max) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s;
}

// 不能单独成词的虚词/疑问字：含这些字的 bigram 不参与匹配（避免「住哪」去硬配「住在…」）
const DROP_CHARS = /[的了吗呢啊呀吧哦嗯哈啦嘛着过得地哪谁什么怎几啥]/;
const STOP_SET = new Set([...CUE_WORDS, ...STOP_WORDS]);
// 先按短语整段剔除（长词优先），再切词：这样「还记得我什么时候说的橘猫」只留下「橘猫」，
// 又不会把「吉他」里的「他」当停用字拆坏。
const STRIP_PHRASES = [...CUE_WORDS, ...STOP_WORDS].filter((w) => w && w.length >= 2).sort((a, b) => b.length - a.length);
function stripPhrases(text) {
  let s = ` ${String(text == null ? '' : text)} `;
  for (const w of STRIP_PHRASES) s = s.split(w).join(' ');
  return s;
}
// 具体词/短语里含这些字不代表要丢：如「吉他」（他）、「上有老」（上）等
const KEEP_WORDS = new Set(['吉他', '其他', '他们', '她们', '它们', '他人', '他乡', '上学', '上班', '上面', '上去', '上来', '下班', '下面', '下去', '下来', '心里', '身上', '事上']);

/** 仅用于显示/测试：把提示词与停用词替换成空格 */
function cleanQueryText(text) {
  let s = ` ${String(text == null ? '' : text)} `;
  for (const w of [...CUE_WORDS, ...STOP_WORDS]) {
    if (w) s = s.split(w).join(' ');
  }
  return s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 内容词：先按 retrieval.tokens 切（字 + bigram + 英文词），再过滤停用词/提示词/虚词字。
 * 先切后滤（而不是先删字再切）是为了保住「吉他」「上班」这类含停用字的词。
 */
function contentTokens(text) {
  const raw = tokens(stripPhrases(text));
  const out = [];
  const seen = new Set();
  for (const t of raw) {
    if (seen.has(t)) continue;
    seen.add(t);
    if (STOP_SET.has(t)) continue;
    if (DROP_CHARS.test(t) && !KEEP_WORDS.has(t)) continue;
    out.push(t);
  }
  return out;
}

function isMedia(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (MEDIA.test(s)) return true;
  // 未带前缀、但明显是画面描述的（很长且含多个视觉词）
  if (s.length > 110 && /(画面|图片|表情包|截屏|构图|背景|镜头|人物|主体)/.test(s)) return true;
  return false;
}

function fmtDate(ts, now = Date.now()) {
  const d = new Date(Number(ts) || 0);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return `${sameYear ? '' : d.getFullYear() + '年'}${d.getMonth() + 1}月${d.getDate()}日`;
}

function recencyBoost(ts, now, halfLifeDays) {
  const ageDays = Math.max(0, (Number(now) - Number(ts)) / DAY_MS);
  return Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
}

/**
 * 分析当前这句话要回忆什么。
 * @returns {{force:boolean, main:string[], weights:Map<string,number>, skip:boolean, raw:string}}
 */
function analyzeQuery(text, { recentTexts = [] } = {}) {
  const raw = String(text == null ? '' : text).trim();
  const force = CUE_WORDS.some((w) => raw.includes(w));
  const main = contentTokens(raw);
  const weights = new Map();
  for (const t of main) weights.set(t, Math.max(weights.get(t) || 0, t.length >= 2 ? 2.0 : 0.7));
  // 最近两条只做轻微消歧，权重远低于当前这句
  for (const t of contentTokens((recentTexts || []).slice(-2).join(' '))) {
    if (!weights.has(t)) weights.set(t, t.length >= 2 ? 0.45 : 0.15);
  }
  const strong = main.filter((t) => t.length >= 2);
  let skip = false;
  if (CHITCHAT.test(raw)) skip = true;
  else if (!main.length) skip = true;
  else if (!force && !strong.length) skip = true;
  else if (!force && main.length < 2 && !strong.length) skip = true;
  return { force, main, strong, weights, skip, raw };
}

function strongHits(docTokens, strong) {
  const set = new Set(docTokens);
  let n = 0;
  for (const t of strong || []) if (t.length >= 2 && set.has(t)) n += 1;
  return n;
}

/**
 * 旧对话原文回忆：在 chat.messages 里按话题找原话（排除 recent 窗口与媒体描述）。
 * @returns {Array<{seq:number, seqs:number[], date:string, ts:number, score:number, relevance:number, lines:Array<{who:string,text:string}>, text:string}>}
 */
function recallMessages(chat, { query, analysis, excludeSeqs = new Set(), now = Date.now(), topK = LIMITS.recallMessageTopK, force = false } = {}) {
  const messages = Array.isArray(chat && chat.messages) ? chat.messages : [];
  if (!messages.length || !analysis || analysis.skip) return [];
  const strong = (analysis.strong || []).filter((t) => t.length >= 2);
  const docs = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (excludeSeqs.has(Number(m.seq))) continue;
    const text = String(m.text || '').trim();
    if (text.length < 4 || isMedia(text)) continue;
    if (m.role === 'assistant' && text.length < 8) continue; // “嗯嗯”“早点休息”这类短应答不当回忆目标
    if (/^（(?:已隐藏|图片|表情|语音)/.test(text)) continue;
    const dt = contentTokens(text);
    if (!dt.length) continue;
    // 有 ≥2 字的实词时，必须命中至少一个（单字「生/日/上」不算数），防止“生日”翻出“今日运势”
    if (strong.length && strongHits(dt, strong) < 1) continue;
    docs.push({ idx: i, m, seq: Number(m.seq) || 0, ts: Number(m.ts) || 0, text, dt });
  }
  if (!docs.length) return [];
  const scores = bm25OnTokens(docs.map((d) => d.dt), analysis.weights);
  const maxBm = Math.max(...scores, 0.0001);
  const minScore = force ? Math.max(0.24, LIMITS.recallMessageMinScore - 0.1) : LIMITS.recallMessageMinScore;
  const minRel = force ? 0.12 : 0.25;
  const scored = [];
  for (let i = 0; i < docs.length; i += 1) {
    const d = docs[i];
    const relevance = Math.min(1, scores[i] / maxBm);
    if (relevance < minRel) continue;
    const rec = recencyBoost(d.ts, now, LIMITS.recallHalfLifeDays || 30);
    const imp = Math.min(1, (d.m.role === 'user' ? 0.8 : 0.65) + (IMPORTANT.test(d.text) ? 0.2 : 0));
    const score = 0.72 * relevance + 0.14 * rec + 0.14 * imp;
    if (score < minScore) continue;
    scored.push({ d, score, relevance });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const cand of scored) {
    if (picked.length >= Math.max(1, topK)) break;
    const near = picked.some((p) => Math.abs(p.d.seq - cand.d.seq) <= 2 || overlap(cand.d.text, p.d.text) >= 0.6);
    if (near) continue;
    picked.push(cand);
  }
  const bySeq = new Map(messages.map((m, i) => [i, m]));
  const hits = picked.map(({ d, score, relevance }) => {
    const lines = [];
    for (const off of [-1, 0, 1]) {
      const m = bySeq.get(d.idx + off);
      if (!m || !m.text) continue;
      // 邻居如果已经属于 recent 窗口（或当前消息），不在“更早以前”里重复展示
      if (off !== 0 && excludeSeqs.has(Number(m.seq))) continue;
      const t = String(m.text || '').trim();
      if (off !== 0 && (isMedia(t) || t.length < 3 || /^（(?:已隐藏|图片|表情|语音)/.test(t))) continue;
      const who = m.role === 'assistant' ? '我' : String(m.name || '对方').slice(0, 12);
      lines.push({ who, text: clip(t, off === 0 ? 96 : 60) });
    }
    const date = fmtDate(d.ts, now);
    const text = `- ${date}\n` + lines.map((l) => `  ${l.who}：${l.text}`).join('\n');
    return { seq: d.seq, seqs: lines.length ? [d.seq] : [], ts: d.ts, date, score: Number(score.toFixed(3)), relevance: Number(relevance.toFixed(3)), lines, text };
  });
  hits.sort((a, b) => a.ts - b.ts);
  return hits;
}

/** 对已分词文档做加权 BM25（与 retrieval.bm25Weighted 同公式；文档已是 token 数组） */
function bm25OnTokens(docs, weights) {
  const n = docs.length;
  const avgLen = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, n);
  const df = new Map();
  for (const doc of docs) for (const t of new Set(doc)) df.set(t, (df.get(t) || 0) + 1);
  const k1 = 1.5;
  const b = 0.75;
  return docs.map((doc) => {
    const tf = new Map();
    for (const t of doc) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const [q, w] of weights) {
      const f = tf.get(q);
      if (!f) continue;
      const idf = Math.log(1 + (n - (df.get(q) || 0) + 0.5) / ((df.get(q) || 0) + 0.5));
      score += Number(w || 1) * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (doc.length / Math.max(1, avgLen)))));
    }
    return score;
  });
}

/** episode 档案候选：episodes.jsonl + 从旧事件反推（老数据没档案也不丢） */
function episodeCandidates(chat) {
  const out = new Map();
  for (const ep of (chat && chat.episodes) || []) {
    if (!ep || !ep.id) continue;
    out.set(ep.id, ep);
  }
  const groups = new Map();
  for (const card of (chat && chat.people ? chat.people.values() : [])) {
    for (const ev of (card && card.events) || []) {
      if (!ev || ev.deleted || !ev.title || !ev.summary) continue;
      const m = String(ev.id || '').match(/^evt_(ep_\d+_\d+)_/);
      const id = m ? m[1] : `evt:${ev.id || ev.title}`;
      if (out.has(id)) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(ev);
    }
  }
  for (const [id, evs] of groups) {
    // 同一段聊天可能拆出多条事件：标题用第一条，摘要拼起来（≤220 字），关键词取并集
    const primary = evs.find((e) => Number(e.importance) >= 0.6) || evs[0];
    const summaries = [];
    for (const e of evs) {
      const sv = String(e.summary || '').trim();
      if (sv && !summaries.includes(sv)) summaries.push(sv);
    }
    const kws = [];
    for (const e of evs) for (const k of e.keywords || []) if (k && !kws.includes(k)) kws.push(String(k));
    const parts = [];
    for (const card of (chat && chat.people ? chat.people.values() : [])) {
      const ev = (card.events || []).find((x) => x && !x.deleted && x.id === primary.id);
      if (ev && Array.isArray(ev.participants)) for (const p of ev.participants) if (!parts.includes(p)) parts.push(p);
    }
    out.set(id, {
      id,
      date: primary.date || '',
      title: primary.title,
      summary: summaries.join('；').slice(0, 260),
      keywords: kws.slice(0, 14),
      participants: parts,
      derived: true,
      at: Math.max(...evs.map((e) => Number(e.createdAt) || Date.parse(`${e.date || ''}T00:00:00`) || 0)),
    });
  }
  return [...out.values()];
}

/** 旧 episode 摘要回忆：按标题/摘要/关键词匹配 */
function recallEpisodes(chat, { analysis, excludeIds = new Set(), now = Date.now(), topK = LIMITS.recallEpisodeTopK, force = false } = {}) {
  if (!analysis || analysis.skip) return [];
  const entries = episodeCandidates(chat).filter((ep) => ep && ep.id && !excludeIds.has(ep.id) && (ep.summary || ep.title));
  if (!entries.length) return [];
  const docs = entries.map((ep) => contentTokens([ep.title, ep.summary, ...(ep.keywords || [])].filter(Boolean).join(' ')));
  const bm = bm25OnTokens(docs, analysis.weights);
  const maxBm = Math.max(...bm, 0.0001);
  const minScore = force ? 0.22 : (LIMITS.recallEpisodeMinScore || 0.3);
  const strong = (analysis.strong || []).filter((t) => t.length >= 2);
  const scored = [];
  for (let i = 0; i < entries.length; i += 1) {
    const ep = entries[i];
    if (strong.length && strongHits(docs[i], strong) < 1) continue;
    const rel = Math.min(1, bm[i] / maxBm);
    if (rel < 0.2) continue;
    const ts = Number(ep.at) || Date.parse(`${ep.date || ''}T00:00:00`) || 0;
    const rec = ts ? recencyBoost(ts, now, LIMITS.recallEpisodeHalfLifeDays || 45) : 0;
    const score = 0.8 * rel + 0.2 * rec;
    if (score < minScore) continue;
    scored.push({ ep, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const cand of scored) {
    if (picked.length >= Math.max(1, topK)) break;
    if (picked.some((p) => overlap(cand.ep.title + ' ' + cand.ep.summary, p.ep.title + ' ' + p.ep.summary) >= 0.7)) continue;
    picked.push(cand);
  }
  return picked.map(({ ep, score }) => ({
    id: ep.id, date: ep.date || '', title: clip(ep.title, 28), summary: clip(ep.summary, 150),
    score: Number(score.toFixed(3)), derived: Boolean(ep.derived),
  }));
}

/**
 * 生成要注入提示词的回忆块。
 * @returns {{block:string, tokens:number, episodes:Array, messages:Array, analysis:object, elapsedMs:number}}
 */
function buildRecallBlock({ chat, query, recentTexts = [], excludeSeqs = new Set(), excludeEpisodeIds = new Set(), now = Date.now(), budgetTokens = 0, activeTopic = '' } = {}) {
  const started = Date.now();
  const analysis = analyzeQuery(query, { recentTexts: [activeTopic, ...(recentTexts || [])].filter(Boolean) });
  const empty = { block: '', tokens: 0, episodes: [], messages: [], analysis, elapsedMs: 0 };
  if (analysis.skip) return empty;
  const budget = Math.max(0, Math.round(Number(budgetTokens) || 0));
  if (budget <= 0) return empty;
  const messages = recallMessages(chat, { query, analysis, excludeSeqs, now, force: analysis.force });
  const episodes = recallEpisodes(chat, { analysis, excludeIds: excludeEpisodeIds, now, force: analysis.force });
  if (!messages.length && !episodes.length) return { ...empty, elapsedMs: Date.now() - started };

  const header = '【更早以前聊过的（按话题从旧记录里翻出来的，不一定全）】';
  const footer = '（对方提到旧事时自然接上；对不上就别硬提；别把这段当档案念，也别说“系统记录里写着”。）';
  const measure = (body) => estimateBudgetTokens(`${body}\n${footer}`);
  const items = [];
  for (const ep of episodes) {
    items.push(`- ${ep.date ? ep.date + ' ' : ''}《${ep.title}》：${ep.summary}`);
  }
  for (const m of messages) items.push(m.text);
  let body = header;
  let pickedEpisodes = [];
  let pickedMessages = [];
  let i = 0;
  for (; i < episodes.length; i += 1) {
    const candidate = `${body}\n${items[i]}`;
    if (measure(candidate) > budget) break;
    body = candidate;
    pickedEpisodes.push(episodes[i]);
  }
  for (let j = 0; j < messages.length; j += 1) {
    const candidate = `${body}\n${items[episodes.length + j]}`;
    if (measure(candidate) > budget) break;
    body = candidate;
    pickedMessages.push(messages[j]);
  }
  if (!pickedEpisodes.length && !pickedMessages.length) return { ...empty, elapsedMs: Date.now() - started };
  const block = `${body}\n${footer}`;
  return {
    block,
    tokens: estimateBudgetTokens(block),
    episodes: pickedEpisodes,
    messages: pickedMessages,
    analysis: { force: analysis.force, main: analysis.main, skip: false },
    elapsedMs: Date.now() - started,
  };
}

module.exports = {
  CUE_WORDS,
  CHITCHAT,
  MEDIA,
  IMPORTANT,
  cleanQueryText,
  contentTokens,
  isMedia,
  analyzeQuery,
  recallMessages,
  recallEpisodes,
  episodeCandidates,
  buildRecallBlock,
  bm25OnTokens,
  fmtDate,
};
