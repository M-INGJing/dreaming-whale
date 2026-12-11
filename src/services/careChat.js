'use strict';

const care = require('./care');
const life = require('./life');

// 演示模式 / 模型失败时用兜底台词；记住上一次，避免连着说同一句。
let lastTemplate = '';
function nextTemplate() {
  const picked = care.pickTemplate(undefined, lastTemplate);
  lastTemplate = picked;
  return picked;
}

// 最近生成的搭话（最多 5 条），用来拦住「同一句话换个说法又说一遍」。
const recentCareTexts = [];

function remember(text) {
  const t = String(text || '').trim();
  if (!t) return;
  recentCareTexts.push(t);
  while (recentCareTexts.length > 5) recentCareTexts.shift();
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

/**
 * 主动搭话的内容：她自己来找你聊一句。
 *
 * 两种模式轮流（有对方近期发言时 55% 接话 / 45% 分享）：
 *   continue：接对方最近说的具体事，禁止泛泛问候；
 *   share：不提问，主动分享自己今天的一件小事。
 * 生成后做两道闸：泛问候拦截 + 与最近 5 条搭话的相似度去重，不合格就换模式重写一次。
 */
async function careForChat(runtime, chatId) {
  const personaCfg = runtime.config.persona || {};
  const name = String(personaCfg.ownerName || '主人');
  const hour = new Date().getHours();
  const recent = recentMessages(runtime, chatId, personaCfg);

  const now = Date.now();
  const recentUserCount = recent.filter(
    (m) => m.who === '对方' && m.ts && now - m.ts < 2 * 3600 * 1000,
  ).length;
  const mode = care.pickCareMode(Math.random, recentUserCount);

  if (runtime.llm.isMock) {
    const text = nextTemplate();
    remember(text);
    return { ok: true, text, mock: true, hour, mode };
  }

  // 分享模式优先说她今天真实发生的事（来自 life 日程），不要随机编
  let lifeEvents = [];
  if (mode === 'share') {
    try { lifeEvents = life.eventsToday(runtime.config || {}) || []; } catch { lifeEvents = []; }
  }

  const generate = async (m) => {
    const { system, user } = care.buildCarePrompt({
      persona: personaCfg, recent, name, hour, now: new Date(), mode: m,
    });
    let material = user;
    if (m === 'share' && lifeEvents.length) {
      material += '\n\n【你今天的事（挑一件分享，不要罗列）】\n- ' + lifeEvents.slice(-3).join('\n- ');
    }
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: material }] });
    return care.cleanCareText(raw);
  };

  const acceptable = (text, m) => Boolean(text)
    && !tooRepetitive(text)
    && !(m === 'continue' && care.careTextTooGeneric(text));

  try {
    let text = await generate(mode);
    if (!acceptable(text, mode)) {
      const alt = mode === 'continue' ? 'share' : 'continue';
      const retry = await generate(alt);
      if (acceptable(retry, alt)) text = retry;
    }
    if (!acceptable(text, mode)) text = nextTemplate();
    remember(text);
    return { ok: true, text, mock: false, hour, mode };
  } catch (err) {
    runtime.logger.warn('搭话模型失败，用内置台词：' + (err && err.message));
    const text = nextTemplate();
    remember(text);
    return { ok: true, text, mock: true, fallback: true, hour, mode };
  }
}

module.exports = {
  careForChat,
  // 测试用
  _recentCareTexts: () => recentCareTexts.slice(),
  _remember: remember,
  _resetCareChat: () => { recentCareTexts.length = 0; lastTemplate = ''; },
};
