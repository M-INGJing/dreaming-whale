'use strict';

const fs = require('node:fs');
const path = require('node:path');
const care = require('./care');
const life = require('./life');

// 演示模式 / 模型失败时用兜底台词；记住上一次，避免连着说同一句。
let lastTemplate = '';
function nextTemplate(mode = 'continue') {
  const picked = care.pickTemplate(undefined, lastTemplate, mode);
  lastTemplate = picked;
  return picked;
}

// 最近生成的搭话（最多 5 条），用来拦住「同一句话换个说法又说一遍」。
const recentCareTexts = [];

function todayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function hasDataDir(config) {
  return Boolean(config && config.paths && config.paths.dataDir);
}

function recentFile(config) {
  const dir = (config && config.paths && config.paths.dataDir) || 'data';
  return path.join(dir, 'care-recent.json');
}

/** 重启后也能记住今天说过什么：跨进程去重（发布/逛展只提一次）。 */
function loadPersisted(config) {
  if (!hasDataDir(config)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(recentFile(config), 'utf8'));
    if (raw && raw.date === todayKey() && Array.isArray(raw.texts)) {
      for (const t of raw.texts) {
        const text = String(t || '').trim();
        if (text && !recentCareTexts.includes(text)) recentCareTexts.push(text);
      }
      while (recentCareTexts.length > 8) recentCareTexts.shift();
    }
  } catch { /* 没有文件/坏了就跳过 */ }
}

function persist(config) {
  if (!hasDataDir(config)) return;
  try {
    fs.mkdirSync(path.dirname(recentFile(config)), { recursive: true });
    fs.writeFileSync(recentFile(config), JSON.stringify({ date: todayKey(), texts: recentCareTexts.slice(-8) }), 'utf8');
  } catch { /* 写不进去不影响发送 */ }
}

function remember(text, config = null) {
  const t = String(text || '').trim();
  if (!t) return;
  recentCareTexts.push(t);
  while (recentCareTexts.length > 8) recentCareTexts.shift();
  if (config) persist(config);
}

function tooRepetitive(text) {
  return recentCareTexts.some((old) => care.textSimilarity(text, old) >= 0.55);
}

/**
 * 取最近的对话（旧→新）。机器人一轮会发多条气泡，所以窗口放宽到 40 条，
 * 真正进 prompt 时 care.formatRecent 会再补更早的对方发言。
 */
function recentMessages(runtime, chatId, personaCfg) {
  if (!chatId) return [];
  const keys = [`wechat:u:${chatId}`, `wechat:g:${chatId}`, chatId];
  for (const key of keys) {
    try {
      const msgs = runtime.store.messages(key, 40) || [];
      if (!msgs.length) continue;
      return msgs
        .filter((m) => m && m.text)
        .map((m) => ({
          who: m.role === 'user' ? '对方' : (personaCfg.name || '我'),
          text: String(m.text).slice(0, 80),
          ts: Number(m.ts) || 0,
          hour: m.ts ? new Date(m.ts).getHours() : undefined,
        }));
    } catch {
      // 换下一个 key
    }
  }
  return [];
}

function minutesOfClock(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 当前没有块时（比如 17:00-18:30 的空档），用下一块的地点判断「该在家还是在外面」。 */
function placeOfNextBlock(day, nowDate) {
  try {
    const now = nowDate.getHours() * 60 + nowDate.getMinutes();
    const rows = (day && day.blocks) || [];
    let best = null;
    for (const b of rows) {
      const start = minutesOfClock(b.start);
      if (start == null) continue;
      if (start > now && (best == null || start < best.start)) best = { start, place: b.place };
    }
    return best && best.place ? String(best.place) : '';
  } catch {
    return '';
  }
}

/**
 * 主动搭话的内容：她自己来找你聊一句。
 *
 * 两种模式轮流（有对方近期发言时 55% 接话 / 45% 分享）：
 *   continue：接对方最近说的具体事，禁止泛泛问候；
 *   share：不提问，主动分享自己今天的一件小事。
 * 生成后做两道闸：泛问候拦截 + 与最近 5 条搭话的相似度去重，不合格就换模式重写一次。
 */
async function careForChat(runtime, chatId, opts = {}) {
  const personaCfg = runtime.config.persona || {};
  const name = String(personaCfg.ownerName || '主人');
  const nowDate = opts.now instanceof Date ? opts.now : new Date();
  loadPersisted(runtime.config || {});
  const hour = nowDate.getHours();
  // 她此刻的真实日程：主动消息必须和它一致（12-12：日程在逛展，她 15:47 说窝沙发）
  let lifeBlock = '';
  let place = '';
  try {
    lifeBlock = life.blockFor(runtime.config || {}, nowDate) || '';
    const day = life.ensureDay(runtime.config || {}, nowDate);
    const cur = life.currentBlock(day, nowDate);
    place = cur && cur.place ? String(cur.place) : placeOfNextBlock(day, nowDate);
  } catch {
    lifeBlock = '';
    place = '';
  }
  const recent = recentMessages(runtime, chatId, personaCfg);

  const now = nowDate.getTime();
  const recentUserCount = recent.filter(
    (m) => m.who === '对方' && m.ts && now - m.ts < 2 * 3600 * 1000,
  ).length;
  const mode = care.pickCareMode(Math.random, recentUserCount);

  if (runtime.llm.isMock) {
    const text = nextTemplate(mode);
    remember(text, runtime.config);
    return { ok: true, text, bubbles: [text], truncated: false, mock: true, hour, mode };
  }

  // 分享模式优先说她今天真实发生的事（来自 life 日程），不要随机编
  let lifeEvents = [];
  if (mode === 'share') {
    try { lifeEvents = life.eventsToday(runtime.config || {}) || []; } catch { lifeEvents = []; }
  }

  const generate = async (m) => {
    const { system, user } = care.buildCarePrompt({
      persona: personaCfg, recent, name, hour, now: nowDate, mode: m, lifeBlock,
    });
    let material = lifeBlock ? '【你现在的真实日程】\n' + lifeBlock + '\n\n' + user : user;
    if (lifeBlock) material += '\n\n（主动消息必须和上面的【你现在】一致；当前地点：' + (place || '家') + '）';
    const said = recentCareTexts.slice(-5);
    if (said.length) {
      material += '\n\n【今天已经主动说过的事（不要再说一遍，换个话题）】\n- ' + said.join('\n- ');
    }
    if (m === 'share' && lifeEvents.length) {
      material += '\n\n【你今天的事（挑一件分享，不要罗列）】\n- ' + lifeEvents.slice(-3).join('\n- ');
    }
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: material }] });
    return care.cleanCareBubbles(raw);
  };

  const acceptable = (text, m) => {
    if (!text) return false;
    if (tooRepetitive(text)) return false;
    if (m === 'continue' && care.careTextTooGeneric(text)) return false;
    // 和当前日程打架（在外面说窝沙发 / 在家说刚出展馆）
    if (care.sceneConflict(text, place)) return false;
    // 同一件事一天主动说两遍（发布/逛展/B站）
    const keys = care.topicKeys(text);
    if (keys.length && recentCareTexts.some((old) => {
      const oldKeys = care.topicKeys(old);
      return keys.some((k) => oldKeys.includes(k));
    })) return false;
    return true;
  };

  try {
    let got = await generate(mode);
    let text = got.text;
    let bubbles = got.bubbles || [];
    let truncated = Boolean(got.truncated);
    if (!acceptable(text, mode)) {
      const alt = mode === 'continue' ? 'share' : 'continue';
      const retry = await generate(alt);
      if (acceptable(retry.text, alt)) {
        text = retry.text;
        bubbles = retry.bubbles || [];
        truncated = Boolean(retry.truncated);
      }
    }
    if (!acceptable(text, mode)) {
      text = nextTemplate(mode);
      bubbles = [text];
      truncated = false;
    }
    if (!bubbles.length) bubbles = [text];
    remember(text, runtime.config);
    return { ok: true, text, bubbles, truncated, mock: false, hour, mode };
  } catch (err) {
    runtime.logger.warn('搭话模型失败，用内置台词：' + (err && err.message));
    const text = nextTemplate(mode);
    remember(text, runtime.config);
    return { ok: true, text, bubbles: [text], truncated: false, mock: true, fallback: true, hour, mode };
  }
}

module.exports = {
  careForChat,
  // 测试用
  _recentCareTexts: () => recentCareTexts.slice(),
  _remember: remember,
  _resetCareChat: () => { recentCareTexts.length = 0; lastTemplate = ''; },
};
