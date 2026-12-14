'use strict';

// 读布尔开关：兼容老配置里的字符串 "false"（Boolean("false") 会被当成开）
const { toBool } = require('../infra/features');

/**
 * 主动搭话（care）：没事的时候她自己来找你说句话，来句自然的关心。
 *
 * 桥接定时问服务端「该不该发」，服务端说该发就生成内容。
 * 区别是这里由调试台控制**时间窗**和**频率**，而且用纯函数算，方便测试。
 *
 * 设计要点：
 *   - 时间窗用 `'09:00-12:00'` 这种字符串，跨零点（22:00-02:00）也认；
 *   - 频率带「稳定抖动」：同一个 lastSentTs 算出来的间隔是固定的，
 *     否则每次轮询都换一个随机值，会造成抖动到临界点时反复横跳；
 *   - 判断逻辑全在这里，服务端只负责调用，桥接只负责定时轮询和发送。
 */

const DEFAULT_WINDOW = '09:00-23:00';

/** 一天里的分钟数：'09:30' → 570 */
function parseClock(text) {
  const m = String(text || '').trim().match(/^(\d{1,2})[:：](\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null;
  if (h < 0 || h > 24 || min < 0 || min > 59) return null;
  if (h === 24 && min !== 0) return null;
  return h * 60 + min;
}

/** '09:00-12:00' → { start: 540, end: 720, raw: '09:00-12:00' }；写错了返回 null */
function parseWindow(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  const cleaned = raw.replace(/[~～—–到至]/g, '-');
  const m = cleaned.match(/^(.+?)-(.+)$/);
  if (!m) return null;
  const start = parseClock(m[1]);
  const end = parseClock(m[2]);
  if (start === null || end === null) return null;
  // 24:00 当一天结束处理
  return { start, end: end === 1440 ? 1440 : end, raw };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatMinutes(min) {
  const m = Math.max(0, Math.min(1440, Math.round(min)));
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** 把配置里的时间段整理成数组；空/写错就退回默认（全天 09:00-23:00） */
function parseWindows(list) {
  const arr = Array.isArray(list) ? list : list ? String(list).split(/[\n,;，；]+/) : [];
  const out = [];
  for (const item of arr) {
    const w = parseWindow(item);
    if (w) out.push(w);
  }
  return out;
}

/** 一个时间点在不在这些时间段里（支持跨零点） */
function inWindows(minutesOfDay, windows) {
  const list = windows && windows.length ? windows : parseWindows([DEFAULT_WINDOW]);
  const now = ((Math.round(minutesOfDay) % 1440) + 1440) % 1440;
  for (const w of list) {
    if (w.start === w.end) continue;                    // 空区间（09:00-09:00）跳过
    if (w.start < w.end) {
      if (now >= w.start && now < w.end) return true;
    } else if (now >= w.start || now < w.end) {          // 跨零点，比如 22:00-02:00
      return true;
    }
  }
  return false;
}

/** 配置 → 规范化的 care 设置（缺省值都在这里，别散落各处） */
function normalizeCare(config) {
  const c = (config && config.care) || {};
  const every = Number(c.everyMinutes);
  const jitter = Number(c.jitterMinutes);
  const maxPerDay = Number(c.maxPerDay);
  const quiet = Number(c.quietAfterMinutes);
  return {
    enabled: toBool(c.enabled, true),
    windows: parseWindows(c.windows),
    everyMinutes: Number.isFinite(every) && every > 0 ? every : 90,
    jitterMinutes: Number.isFinite(jitter) && jitter >= 0 ? jitter : 25,
    maxPerDay: Number.isFinite(maxPerDay) && maxPerDay >= 0 ? maxPerDay : 6,
    quietAfterMinutes: Number.isFinite(quiet) && quiet >= 0 ? quiet : 20,
  };
}

/**
 * 稳定的抖动：同一个 lastSentTs 永远算出同一个偏移。
 * 用简单的 32 位混合，不用真随机，避免轮询时反复横跳。
 */
function stableJitter(lastSentTs, jitterMinutes) {
  if (!jitterMinutes) return 0;
  let x = Math.abs(Math.floor(Number(lastSentTs) || 0)) % 2147483647;
  x = (x ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  const span = jitterMinutes * 2;
  return (x % (span + 1)) - jitterMinutes;
}

/**
 * 现在该不该主动搭话。
 *
 * @param {object} config 整份配置（读 care 段）
 * @param {object} opts
 *   - lastSentTs   上次主动搭话的时间（毫秒），0 = 从没发过
 *   - sentToday    今天已经发了几次
 *   - now          当前时间（毫秒），测试用
 * @returns {{due:boolean, reason:string, ...}}
 */
function careDue(config, { lastSentTs = 0, sentToday = 0, now = Date.now() } = {}) {
  const care = normalizeCare(config);
  if (!care.enabled) return { due: false, reason: 'disabled', care };

  const d = new Date(now);
  const minutesOfDay = d.getHours() * 60 + d.getMinutes();
  const windows = care.windows.length ? care.windows : parseWindows([DEFAULT_WINDOW]);
  if (!inWindows(minutesOfDay, windows)) {
    return {
      due: false,
      reason: 'out_of_window',
      now: formatMinutes(minutesOfDay),
      windows: windows.map((w) => w.raw),
      sentToday: Number(sentToday),
      maxPerDay: care.maxPerDay,
      gapMinutes: null,
      waitMinutes: null,
    };
  }

  if (care.maxPerDay > 0 && Number(sentToday) >= care.maxPerDay) {
    return {
      due: false,
      reason: 'daily_cap',
      sentToday: Number(sentToday),
      maxPerDay: care.maxPerDay,
      gapMinutes: null,
      waitMinutes: null,
    };
  }

  // 抖动只用来「打散节奏」，不能盖过用户明确设的间隔：
  // 比如 everyMinutes=1、jitterMinutes=25，再不收窄就变成等 22 分钟，等于设置没生效。
  const jitterCap = Math.max(0, Math.floor(care.everyMinutes / 2));
  const jitter = stableJitter(lastSentTs, Math.min(care.jitterMinutes, jitterCap));
  const gapMinutes = Math.max(1, care.everyMinutes + jitter);
  const gapMs = gapMinutes * 60 * 1000;
  const elapsed = lastSentTs ? now - Number(lastSentTs) : Infinity;
  if (lastSentTs && elapsed < gapMs) {
    return {
      due: false,
      reason: 'too_soon',
      waitMinutes: Math.max(1, Math.ceil((gapMs - elapsed) / 60000)),
      gapMinutes,
      sentToday: Number(sentToday),
      maxPerDay: care.maxPerDay,
    };
  }

  return {
    due: true,
    reason: 'ok',
    gapMinutes,
    now: formatMinutes(minutesOfDay),
    sentToday: Number(sentToday),
    maxPerDay: care.maxPerDay,
    waitMinutes: null,
  };
}

/** 演示模式 / 模型挂了时候的兜底台词（她主动开口的那几种） */
const CARE_TEMPLATES = [
  '在干啥呢',
  '吃了吗，今天过得怎么样',
  '在忙吗，我就问一句',
  '干嘛呢，有没有好好吃饭',
  '闲下来没，陪我说句话',
  '今天过得开心不',
  '这会儿在忙啥呢',
  '有没有什么想跟我说的',
];

const CARE_SHARE_TEMPLATES = [
  '今天有点累，想跟你说句话',
  '刚忙完一阵，想起你了',
  '今天过得还挺快',
  '突然想听你说两句',
];

function pickTemplate(rng = Math.random, avoid = '', mode = 'continue') {
  const poolAll = mode === 'share' ? CARE_SHARE_TEMPLATES : null;
  if (poolAll) {
    const banned = String(avoid || '').trim();
    const pool = banned ? poolAll.filter((t) => t !== banned) : poolAll;
    const src = pool.length ? pool : poolAll;
    const i = Math.floor(rng() * src.length);
    return src[Math.min(src.length - 1, Math.max(0, i))];
  }
  const banned = String(avoid || '').trim();
  const pool = banned ? CARE_TEMPLATES.filter((t) => t !== banned) : CARE_TEMPLATES;
  const src = pool.length ? pool : CARE_TEMPLATES;
  const i = Math.floor(rng() * src.length);
  return src[Math.min(src.length - 1, Math.max(0, i))];
}

/**
 * 生成「主动搭话」用的提示词。
 * 参考最近聊过什么：别重复、接着话头问，比干巴巴一句「在干啥」自然。
 */
/**
 * 搭话里禁止出现的泛泛问候（模型最容易偷懒的几句）
 */
const CARE_BAN_TERMS = ['吃了没', '吃饭了吗', '吃了吗', '在忙吗', '在干嘛', '在干啥', '干嘛呢', '今天过得怎么样'];

function careTimePart(hour) {
  if (!Number.isFinite(hour)) return '';
  return hour < 6 ? '凌晨' : hour < 11 ? '早上' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 23 ? '晚上' : '深夜';
}

/**
 * 这轮搭话走哪种模式：
 *   continue = 接对方最近说过的事；
 *   share    = 不接话，主动分享自己的一件事/念头。
 * 最近没有对方发言时只能分享（否则必然变成泛泛问候）。
 */
function pickCareMode(rng = Math.random, recentUserCount = 0) {
  if (!Number(recentUserCount)) return 'share';
  return rng() < 0.55 ? 'continue' : 'share';
}

function careTextTooGeneric(text) {
  const t = String(text || '');
  return CARE_BAN_TERMS.some((w) => t.includes(w));
}

/** 字符二元组 Jaccard，用来判断两条搭话是不是太像 */
function textSimilarity(a, b) {
  const grams = (s) => {
    const t = String(s || '').replace(/\s+/g, '');
    const out = new Set();
    for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2));
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (!ga.size || !gb.size) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  return inter / (ga.size + gb.size - inter);
}

/** recent 既接受字符串数组（旧接口），也接受 {who,text,hour} 结构化消息 */
function formatRecent(recent, limit = 14, extraUser = 6) {
  const arr = (recent || []).slice();
  if (!arr.length) return '';
  const tail = arr.slice(-limit);
  const tailSet = new Set(tail);
  // 机器人一轮会发多条气泡，最近 14 条可能只剩自己的话；
  // 更早的对方发言补进来，避免「刚聊过的事看不见」。
  const olderUser = arr.slice(0, Math.max(0, arr.length - limit))
    .filter((item) => item && item.who === '对方' && !tailSet.has(item))
    .slice(-Math.max(0, extraUser));
  const rows = olderUser.map((item) => ({ item, early: true }))
    .concat(tail.map((item) => ({ item, early: false })));
  return rows.map(({ item, early }) => {
    if (typeof item === 'string') return item;
    const who = String((item && item.who) || '') || '对方';
    const hour = Number(item && item.hour);
    const when = Number.isFinite(hour) ? String(hour).padStart(2, '0') + ':00 ' : '';
    const tag = early ? '（更早）' : '';
    return when + who + '：' + tag + String((item && item.text) || '').slice(0, 60);
  }).join('\n');
}

/**
 * 生成「主动搭话」用的提示词。
 *
 * mode='continue'：必须接对方最近说的具体事，禁止「吃了没/在忙吗」这类泛问候；
 * mode='share'：不提问，主动分享自己今天的一件小事/念头。
 */
const INDOOR_SCENE = /(窝在|沙发|窗台|被窝|床上|被窝里|家里|屋里|阳台|厨房|客厅|在家|煮点|煮饭|做饭|下厨|开火)/;
const OUTDOOR_SCENE = /(刚从展馆|逛展回来|在展馆|在商场|在街上|在市区|逛展|逛街上)/;

function placeIsHome(place) {
  const p = String(place || '');
  if (!p) return true;
  return /家|屋里|室内/.test(p);
}

/**
 * 主动搭话和当前日程是否打架：
 *   日程在外面（市区/外面/餐馆…），不许说「窝在沙发/窗台/被窝」；
 *   日程在家，不许说「刚从展馆出来/在商场」。
 */
function sceneConflict(text, place) {
  const t = String(text || '');
  if (!t) return '';
  if (!placeIsHome(place) && INDOOR_SCENE.test(t)) return 'indoor_while_out';
  if (placeIsHome(place) && OUTDOOR_SCENE.test(t)) return 'outdoor_while_home';
  return '';
}

/** 粗粒度主题：用来拦「同一件事一天主动说两遍」（尤其是发布、逛展）。 */
function topicKeys(text) {
  const t = String(text || '');
  const keys = [];
  if (/(发布|第\d+集|播放量|播放)/.test(t)) keys.push('publish');
  if (/(逛展|展馆|看展)/.test(t)) keys.push('expo');
  if (/(B站|视频|刷到|刷了)/.test(t)) keys.push('bili');
  return keys;
}

const CARE_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
function careNowPhrase(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${CARE_WEEKDAYS[d.getDay()]} ${hh}:${mm}`;
}

function buildCarePrompt({ persona = {}, recent = [], name = '', hour = null, now = null, mode = 'continue', lifeBlock = '' } = {}) {
  const who = String(persona.name || '鲸鲸');
  const master = String(persona.ownerName || '主人');
  const shared = [
    '你叫' + who + '，现在是你自己主动找人说话（对方没先开口）。',
    '对方叫「' + (name || master) + '」。',
    '只输出 1~3 句短话，每句 6~20 个字，像真人随手发的微信；每句一行。',
    '- 宁短勿长：一句话能说完就别拉长；想说的多就拆成两三行，不要写成一大段。',
    '- 不要自我介绍，不要说「我是 AI / 模型」，不要解释为什么找他。',
    '- 不要用颜文字堆砌（最多一个），不要用「~」。',
    '- 只输出这一句话本身，不要引号，不要换行。',
  ];
  if (lifeBlock) {
    shared.push('- 下面是你的真实日程；主动消息必须和它一致。日程说在外面（逛展/路上/市区/外面/餐馆），就不许写「窝在/沙发/窗台/被窝/床/家里/屋里」这类居家场景；日程说在家，也别编「刚从展馆出来」「在商场」。');
  }
  if (now) {
    shared.push('- 现在是 ' + careNowPhrase(now) + '（北京时间）；语气跟这个时间搭一点，别自己换算成别的钟点（比如实际 21:38 不能说「十一点了」）。');
  } else {
    const part = careTimePart(hour);
    if (part) shared.push('- 现在是' + part + '，语气跟这个时间搭一点。');
  }

  const lines = mode === 'share'
    ? shared.concat([
      '',
      '这次不要问候、不要提问，主动分享你自己：',
      '- 讲一件你「今天做过的 / 看到的 / 想到的」小事，用你的人设口吻，具体一点。',
      '- 不要问对方问题，不要索取回应；可以带一句自己的感受。',
      '- 不要出现这些词：' + CARE_BAN_TERMS.join(' / ') + '。',
    ])
    : shared.concat([
      '',
      '这次要接住对方最近说的话，不是泛泛问候：',
      '- 先从下面「最近对话」里挑一个对方提到的具体东西（吃了什么、在做什么、提到的事或情绪），一句话接上去。',
      '- 必须落到那个具体细节上（比如对方说吃了火锅，就聊火锅），不许换成泛泛的问候。',
      '- 不要出现这些词：' + CARE_BAN_TERMS.join(' / ') + '。',
      '- 不要重复你最近已经说过的搭话，不要追问隐私。',
    ]);

  const recentText = formatRecent(recent);
  let user;
  if (!recentText) {
    user = mode === 'share'
      ? '你们有一阵没说话了。直接分享你的一件小事，不要提问。'
      : '你们有一阵没说话了。这次改成主动分享你自己的一件小事，不要提问。';
  } else {
    user = '最近对话（旧→新）：\n' + recentText;
    if (mode === 'share') user += '\n\n（这次不要接上面的话，讲你自己的事。）';
  }
  return { system: lines.join('\n'), user, mode };
}

/** 清理模型输出：先取第一行，再去掉引号 / 波浪号 */
const CARE_BUBBLE_MAX = 20;
const CARE_MAX_BUBBLES = 3;
const CARE_TOTAL_MAX = 120;

function _cleanLine(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '').trim();
  s = s.replace(/\s+/g, ' ');
  return s;
}

function _stripTail(s) {
  return String(s || '').replace(/[。！!；;，,、~～\s]+$/g, '').trim();
}

/**
 * 主动搭话拆气泡：不截断，太长就按标点拆成多条短句（更像真人连发几条微信）。
 * 规则：先按行/句末标点切句；长句再按逗号拆；每条约 20 字；最多 3 条；
 * 极端超长（>120 字）才在句边界截断并标记。
 * @returns {{text:string,bubbles:string[],truncated:boolean}}
 */
function cleanCareBubbles(raw) {
  const source = String(raw == null ? '' : raw);
  const lines = source.split(/\r?\n/).map(_cleanLine).filter(Boolean);
  const bubbles = [];
  for (const line of lines) {
    // 一行内：先按句末标点切句；长句再按逗号拆；再打包成 <=20 字的气泡
    const units = [];
    const parts = line.match(/[^。！!？?；;]+[。！!？?；;]?/g) || [line];
    for (const part of parts) {
      const t = part.trim();
      if (!t) continue;
      if (t.length <= CARE_BUBBLE_MAX) { units.push(t); continue; }
      const clauses = t.split(/(?<=[，,])/).map((x) => x.trim()).filter(Boolean);
      let acc = '';
      for (const c of clauses) {
        if (!acc) acc = c;
        else if ((acc + c).length <= CARE_BUBBLE_MAX) acc += c;
        else { units.push(acc); acc = c; }
      }
      if (acc) units.push(acc);
    }
    let cur = '';
    for (const u of units) {
      if (!cur) cur = u;
      else if ((cur + u).length <= CARE_BUBBLE_MAX) cur += u;
      else { bubbles.push(cur); cur = u; }
    }
    if (cur) bubbles.push(cur);
  }
  let out = bubbles.map(_stripTail).filter(Boolean);
  if (!out.length) return { text: '', bubbles: [], truncated: false };
  if (out.length > CARE_MAX_BUBBLES) {
    const tail = _stripTail(out.slice(CARE_MAX_BUBBLES - 1).join('，'));
    out = [...out.slice(0, CARE_MAX_BUBBLES - 1), tail];
  }
  let truncated = false;
  if (out.join('\n').length > CARE_TOTAL_MAX) {
    let acc = '';
    for (const b of out) {
      if ((acc + b).length > CARE_TOTAL_MAX) break;
      acc += (acc ? '\n' : '') + b;
    }
    if (!acc) acc = out[0].slice(0, CARE_TOTAL_MAX);
    out = acc.split('\n');
    truncated = true;
  }
  return { text: out.join('\n'), bubbles: out, truncated };
}

function cleanCareText(raw) {
  // 兼容旧调用：只取第一行并清洗，不再截断
  const first = String(raw == null ? '' : raw).split(/\r?\n/).map(_cleanLine).filter(Boolean)[0] || '';
  return first.replace(/[~～]+\s*$/g, '').trim();
}

/** 白名单默认值：主人 + 文件传输助手（自己给自己发，永远安全） */
function defaultWhitelist(config) {
  const out = [];
  const masters = ((config && config.persona && config.persona.master) || {}).wxids || [];
  for (const id of masters) {
    const wxid = String(id || '').trim();
    if (wxid) out.push(wxid);
  }
  out.push('filehelper');
  return [...new Set(out)];
}

/**
 * 当前生效的白名单（wxid 列表）。
 * 没配就退回默认值（主人 + 文件传输助手），而不是空数组 —— 空数组会让这个功能静默失效。
 */
function careWhitelist(config) {
  const raw = config && config.care && config.care.whitelist;
  const list = Array.isArray(raw) ? raw : (raw ? String(raw).split(/[\n,;，；\s]+/) : []);
  const out = list.map((x) => String(x || '').trim()).filter(Boolean);
  return out.length ? [...new Set(out)] : defaultWhitelist(config);
}

/** 是不是主人（wxid 命中，或 filehelper 视为主人自己的会话） */
function isMasterTarget(config, wxid, contacts = null) {
  const id = String(wxid || '').trim();
  if (!id) return false;
  if (id === 'filehelper') return true;
  const masters = ((config && config.persona && config.persona.master) || {}).wxids || [];
  if (masters.some((m) => String(m || '').trim() && String(m).trim() === id)) return true;
  // 没填 wxid 时按昵称兜底（以前 wxids 为空 → 一个目标都发不出去）
  const names = ((config && config.persona && config.persona.master) || {}).names || [];
  const hit = contacts && typeof contacts.get === 'function' ? contacts.get(id) : null;
  const label = hit ? (hit.name || hit.label) : '';
  return Boolean(label) && names.some((n) => String(n || '').trim() && String(n).trim() === label);
}

/**
 * 白名单是否被显式配置过（空数组 = 没配，走默认值）。
 * 默认值只带主人 wxid + filehelper；wxid 没填时靠这里再用昵称从联系人缓存里补。
 */
function hasExplicitWhitelist(config) {
  const raw = config && config.care && config.care.whitelist;
  const list = Array.isArray(raw) ? raw : (raw ? String(raw).split(/[\n,;，；\s]+/) : []);
  return list.map((x) => String(x || '').trim()).filter(Boolean).length > 0;
}

/** 昵称 → wxid（主人名单只填了昵称时的兜底） */
function resolveByName(contacts, names) {
  if (!contacts || !Array.isArray(contacts.items) || !Array.isArray(names)) return [];
  const wanted = names.map((n) => String(n || '').trim()).filter(Boolean);
  if (!wanted.length) return [];
  return contacts.items
    .filter((item) => !item.isGroup && (wanted.includes(item.name) || wanted.includes(item.remark)))
    .map((item) => item.wxid);
}

/**
 * 把白名单解析成「能发给谁」的候选列表。
 *
 * @param {object} config
 * @param {object} opts
 *   - contacts  联系人缓存（ContactsCache），用来把 wxid 变成显示名、判断是不是群
 *   - onlyMaster / allowOthers / allowGroups  覆盖配置（测试用）
 * @returns {Array<{wxid,name,isGroup,kind}>}
 */
function careTargets(config, { contacts = null, onlyMaster, allowOthers, allowGroups } = {}) {
  const cfg = (config && config.care) || {};
  const master = onlyMaster === undefined ? !(cfg.allowOthers === true) : Boolean(onlyMaster);
  const others = allowOthers === undefined ? cfg.allowOthers === true : Boolean(allowOthers);
  const groups = allowGroups === undefined ? cfg.allowGroups === true : Boolean(allowGroups);
  let whitelist = careWhitelist(config);
  // 主人只填了昵称、没填 wxid：从联系人缓存里把 wxid 补进默认白名单
  if (!hasExplicitWhitelist(config) && contacts) {
    const names = ((config && config.persona && config.persona.master) || {}).names || [];
    const extra = resolveByName(contacts, names);
    if (extra.length) whitelist = [...new Set([...whitelist, ...extra])];
  }
  const out = [];
  for (const raw of whitelist) {
    const wxid = String(raw).trim();
    const isFile = wxid === 'filehelper';
    const isGroup = !isFile && /@chatroom$/i.test(wxid);
    const hit = contacts && typeof contacts.get === 'function' ? contacts.get(wxid) : null;
    const name = isFile ? '文件传输助手' : (hit ? hit.label || hit.name : wxid);
    const masterHit = isFile || isMasterTarget(config, wxid, contacts);
    if (isGroup) {
      if (!groups) continue;
    } else if (!masterHit) {
      // 非主人的私聊：只有开了「允许主动找别人」才发
      if (master && !others) continue;
      if (!master && !others) continue;
    }
    out.push({ wxid, name, isGroup, kind: isGroup ? 'group' : (masterHit ? 'master' : 'other') });
  }
  // 排序：真主人 → 文件传输助手 → 别人的私聊 → 群（主人优先，别先发给自己）
  const rank = (t) => (t.wxid === 'filehelper' ? 1 : t.kind === 'master' ? 0 : t.kind === 'other' ? 2 : 3);
  out.sort((a, b) => rank(a) - rank(b));
  return out;
}

/**
 * 现在该不该发、发给谁 —— 唯一的判定点（桥接只负责问、发、回执）。
 *
 * @param {object} config
 * @param {object} opts
 *   - contacts    联系人缓存
 *   - lastSentTs  上次主动搭话时间（毫秒）
 *   - sentToday   今天已发次数
 *   - activeWxids 最近正在聊的会话（quietAfterMinutes 内），跳过
 *   - now
 */
function careDecide(config, { contacts = null, lastSentTs = 0, sentToday = 0, activeWxids = [], now = Date.now() } = {}) {
  const base = careDue(config, { lastSentTs, sentToday, now });
  if (!base.due) return { ...base, due: false, target: null };
  const targets = careTargets(config, { contacts });
  if (!targets.length) {
    const cfg = (config && config.care) || {};
    const whitelist = careWhitelist(config);
    return {
      ...base,
      due: false,
      reason: whitelist.length ? 'whitelist_filtered' : 'whitelist_empty',
      target: null,
      whitelist,
      onlyMaster: !(cfg.allowOthers === true),
      allowOthers: cfg.allowOthers === true,
      allowGroups: cfg.allowGroups === true,
    };
  }
  const busy = new Set((activeWxids || []).map((x) => String(x)));
  const target = targets.find((t) => !busy.has(t.wxid)) || null;
  if (!target) return { ...base, due: false, reason: 'all_busy', target: null, targets };
  return { ...base, due: true, target, targets };
}

module.exports = {
  formatRecent,
  CARE_BAN_TERMS,
  pickCareMode,
  careTextTooGeneric,
  textSimilarity,
  careTimePart,
  parseClock,
  parseWindow,
  parseWindows,
  inWindows,
  normalizeCare,
  stableJitter,
  careDue,
  careWhitelist,
  defaultWhitelist,
  careTargets,
  careDecide,
  isMasterTarget,
  CARE_TEMPLATES,
  pickTemplate,
  buildCarePrompt,
  sceneConflict,
  topicKeys,
  cleanCareText,
  cleanCareBubbles,
  formatMinutes,
  DEFAULT_WINDOW,
};
