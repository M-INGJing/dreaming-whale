'use strict';

/**
 * few-shot 从真实对话抽样：把「主人没纠正过的回复」当成说话示例，替代硬编码的那 4 组。
 *
 * 判「没纠正」的启发式：一条 assistant 回复，紧接着的下一条 user 消息不是纠正语
 * （「别说 / 重说 / 换个说法…」），就算主人（或其他人）没纠正它；回复后面没有下一条
 * 就保守算「没纠正」。只挑满足质量门槛的（长度适中、无 AI 味、无 [[cap]]/[[sticker]] 标记）。
 *
 * 隔离（人格一致性 P0-1）：
 *  - 样例**只来自当前会话**（`chatId`）：以前遍历 data/memory/chats 下所有会话，
 *    别的聊天的原话会被带进提示词，还可能被当成她自己的经历。
 *  - 缓存键带上 chatId / 场景 / personaVersion / 人设文件 mtime：换人设、改人设都会重抽。
 *  - 人设文件 mtime 之前的消息一律不入池：那些话是「上一版人设」说的。
 *  - 只丢**高风险自述**（年龄 / 城市 / 学校 / 职业），「我在看剧」这种日常句保留——
 *    过滤太狠会把池子抽空，回退到硬编码示例反而制造一次语气突变。
 *
 * 结果按上面的键缓存：few-shot 是提示词的一部分，进程内必须稳定。
 * 抽不到或不足就返回 null，由调用方回退硬编码 exampleLines()。
 */

const fs = require('node:fs');
const path = require('node:path');
const { chatHash } = require('../memory/hash');

const AI_WORDS = ['作为一个 AI', '语言模型', '希望这能帮到你', '还有什么可以帮', '总的来说', '首先，', '其次，'];
// 纠正语（针对「鲸鲸说话方式」的负面反馈），只看开头
const CORRECTION_RE = /^(别说|别这么|别用|别学|重说|重新说|换个说法|换个语气|正常点|别装|别复读|太假|像个人|说人话|好好说|你这(话|说的)|不要这(样|么)说)/;

/**
 * 高风险自述：样例一旦带上「我多大 / 我在哪 / 我在哪上学 / 我干什么工作」，
 * 模型会把它当成自己的设定去回答下一轮（11-10 日志里「在深圳读的、计算机方向」就是这么来的）。
 * 只拦身份类，日常状态句（我在看剧 / 我刚吃完）不动。
 */
const SELF_CLAIM_RES = [
  /我(今年)?\s*\d{1,2}\s*岁/,
  /(本科|硕士|研究生|博士|大专|高中|初中|小学)(毕业|在读|学历)?/,
  /我(在|住)[^，。！？,.!?\s]{0,8}(市|省|县|区|大学|学院|学校|公司|厂|店|部)/,
  /我(在|住)(北京|上海|广州|深圳|杭州|成都|武汉|南京|西安|重庆|苏州|天津|长沙|青岛|厦门|郑州|合肥|福州|济南|昆明|大连|沈阳|哈尔滨)/,
  /我[^，。！？,.!?\s]{0,6}(读的|念的|念书|读书|上学)/,
  /我(读|念|学)[^，。！？,.!?\s]{0,8}(大学|学院|专业|研究生|本科|高中|初中)/,
  /我(是|当|做)(个|一名|一个)?(学生|老师|程序员|工程师|医生|护士|设计师|自由职业|打工人|上班族|老板|主播|写手|画师|律师|会计)/,
];

/** 是否一条纠正语 */
function isCorrection(text) {
  return CORRECTION_RE.test(String(text || '').trim());
}

/** user 提问是否合格：非空、不是纯表情 */
function goodUser(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\s，。！？!?.,、]+$/u.test(t)) return false;
  return true;
}

/** assistant 回复里有没有「关于她自己」的高风险自述 */
function hasSelfClaim(text) {
  const t = String(text || '');
  return SELF_CLAIM_RES.some((re) => re.test(t));
}

/** assistant 回复是否合格：长度适中、无 AI 味、无能力/表情包标记、无 10 位以上连续数字、无高风险自述 */
function goodAssistant(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  const len = Array.from(t).length;
  if (len < 4 || len > 60) return false;
  if (t.includes('[[')) return false;
  if (/^\//.test(t)) return false;
  if (AI_WORDS.some((w) => t.includes(w))) return false;
  if (/\d{10,}/.test(t)) return false;
  if (hasSelfClaim(t)) return false;
  return true;
}

/**
 * 从一条消息序列里抽「user → assistant」对（只保留没被纠正的）。纯函数，可测。
 * @param {Array<{role:string,text:string,ts?:number,seq?:number}>} messages
 * @param {{maxPairs?:number, rng?:()=>number, sinceTs?:number}} opts
 * @returns {Array<{user:string, assistant:string}>}
 */
function pickPairs(messages, opts = {}) {
  const sinceTs = Number(opts.sinceTs) || 0;
  const list = (messages || [])
    .filter((m) => m && m.role && typeof m.text === 'string')
    .filter((m) => !sinceTs || (Number(m.ts) || 0) >= sinceTs)
    .sort((a, b) => ((Number(a.ts) || 0) - (Number(b.ts) || 0)) || ((Number(a.seq) || 0) - (Number(b.seq) || 0)));
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].role !== 'assistant') continue;
    const prev = list[i - 1];
    const next = list[i + 1];
    if (!prev || prev.role !== 'user') continue;
    if (next && next.role === 'user' && isCorrection(next.text)) continue;
    if (!goodUser(prev.text) || !goodAssistant(list[i].text)) continue;
    out.push({ user: String(prev.text).trim(), assistant: String(list[i].text).trim() });
  }
  const n = Math.max(0, Number(opts.maxPairs) || 4);
  if (out.length <= n) return out;
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  // 保留最近的（更贴近当前状态），其余按 rng 抽满 n
  const tail = out.slice(-n);
  const head = out.slice(0, -n);
  while (tail.length < n && head.length) {
    const idx = Math.floor(rng() * head.length);
    tail.unshift(head.splice(idx, 1)[0]);
  }
  return tail;
}

function readMessages(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const msgs = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let m;
    try {
      m = JSON.parse(s);
    } catch {
      continue;
    }
    if (m && m.role && typeof m.text === 'string') msgs.push(m);
  }
  return msgs;
}

function readMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch {
    return {};
  }
}

/**
 * 读会话的 messages.jsonl，抽候选对。
 * 给了 chatId 就**只看这一个会话**（默认行为）；没给才退回扫全部，并可按场景过滤。
 * @param {object} config
 * @param {{chatId?:string, chatType?:string, perChat?:number, sinceTs?:number, maxPairs?:number}} opts
 */
function collect(config, opts = {}) {
  const dataDir = (config && config.paths && config.paths.dataDir) || '';
  if (!dataDir) return [];
  const root = path.join(dataDir, 'memory', 'chats');
  const perChat = Math.max(50, Number(opts.perChat) || 200);
  const wantChatId = String(opts.chatId || '').trim();
  const wantType = opts.chatType === 'group' ? 'group' : (opts.chatType === 'private' ? 'private' : '');
  let dirs;
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return [];
  }
  // chatId 传的是会话 key（`platform:type:id`），目录名是它的 sha1 前 16 位
  const onlyHash = wantChatId ? chatHash(wantChatId) : '';
  const pairs = [];
  for (const d of dirs) {
    if (onlyHash && d !== onlyHash) continue;
    const dir = path.join(root, d);
    if (!onlyHash && wantType) {
      const meta = readMeta(dir);
      const type = meta.chatType === 'group' ? 'group' : 'private';
      if (type !== wantType) continue;
    }
    const msgs = readMessages(path.join(dir, 'messages.jsonl'));
    if (!msgs) continue;
    for (const p of pickPairs(msgs.slice(-perChat), opts)) pairs.push(p);
  }
  // 目录名算法要是哪天变了，按 meta.json 里的 chatId 再兜一次，别让样例池凭空清空
  if (onlyHash && !pairs.length) {
    for (const d of dirs) {
      if (d === onlyHash) continue;
      const dir = path.join(root, d);
      if (String(readMeta(dir).chatId || '') !== wantChatId) continue;
      const msgs = readMessages(path.join(dir, 'messages.jsonl'));
      if (!msgs) continue;
      for (const p of pickPairs(msgs.slice(-perChat), opts)) pairs.push(p);
    }
  }
  return pairs;
}

/** 人设最后一次改动的时间：persona.json 的 mtime。读不到就当 0（不过滤）。 */
function personaChangedAt(config) {
  try {
    const dataDir = (config && config.paths && config.paths.dataDir) || '';
    if (!dataDir) return 0;
    return Number(fs.statSync(path.join(dataDir, 'persona.json')).mtimeMs) || 0;
  } catch {
    return 0;
  }
}

// 每个会话一份样例，进程内稳定；超过上限就淘汰最久没用的
const CACHE_MAX = 64;
const _cache = new Map();
let _lastStats = { key: '', pairs: 0, used: 0 };

function cacheKey(config, opts = {}) {
  const dataDir = (config && config.paths && config.paths.dataDir) || '';
  const version = String((config && config.persona && config.persona.personaVersion) || '');
  return [
    dataDir,
    String(opts.chatId || ''),
    opts.chatType === 'group' ? 'group' : (opts.chatType === 'private' ? 'private' : ''),
    version,
    String(personaChangedAt(config)),
  ].join('|');
}

/**
 * 抽不到返回 null（调用方回退硬编码 exampleLines）。
 * @param {object} config
 * @param {{chatId?:string, chatType?:string, maxPairs?:number, perChat?:number}} opts
 * @returns {string[]|null}
 */
function sample(config, opts = {}) {
  const key = cacheKey(config, opts);
  if (_cache.has(key)) {
    const hit = _cache.get(key);
    // 命中也要刷新顺序，免得被当成最久没用的淘汰掉
    _cache.delete(key);
    _cache.set(key, hit);
    return hit;
  }
  const sinceTs = personaChangedAt(config);
  const pairs = collect(config, { ...opts, sinceTs });
  const maxPairs = Math.max(1, Number(opts.maxPairs) || 4);
  // 保留最近的（更贴近当前状态）；随机化留给 collect 内部的 pickPairs
  const chosen = pairs.slice(-maxPairs);
  let lines = null;
  if (chosen.length) {
    lines = [
      '【说话示例（只学语气，别照抄）】',
      '示例里的事不是你的经历，别当成自己做过的事；只学语气和长短。',
    ];
    for (const p of chosen) {
      lines.push('对方：' + p.user, '你：' + p.assistant);
    }
  }
  _lastStats = { key, pairs: pairs.length, used: chosen.length };
  _cache.set(key, lines);
  while (_cache.size > CACHE_MAX) _cache.delete(_cache.keys().next().value);
  return lines;
}

/** 观测用：上一次 sample 抽到几条、用了几条（回退率 = used 为 0 的比例） */
function lastStats() {
  return { ..._lastStats };
}

/** 测试用：清缓存 */
function reset() {
  _cache.clear();
  _lastStats = { key: '', pairs: 0, used: 0 };
}

module.exports = {
  pickPairs, isCorrection, collect, sample, reset, lastStats,
  goodUser, goodAssistant, hasSelfClaim, AI_WORDS, SELF_CLAIM_RES,
};
