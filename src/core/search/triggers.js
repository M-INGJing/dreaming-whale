'use strict';

/**
 * 联网搜索的触发规则（纯函数，0 token，方便单测）。
 *
 * 三层分流：
 *   must  —— 明确该搜：明确要求查、天气/热搜、时效/易变话题的事实询问；
 *   never —— 明确不搜：闲聊、情绪、私人、观点、创作、本地时间/常识；
 *   auto  —— 拿不准：交给 LLM 路由判断。
 *
 * 目标：该搜的别省（积极），不该搜的别烦（合适）；路由只处理真正的灰区。
 */

const policy = require('./policy');

const RE = {
  explicit: /(帮我|给我|你)?(查一下|查一查|查查|查下|搜一下|搜一搜|搜搜|搜下|搜索一下|搜索|查询|百度一下|google|上网查|联网查|联网搜|找一下|找找)/i,
  weather: /(天气|气温|温度|下雨|下雪|降雨|降雪|刮风|大风|降温|升温|冷不冷|热不热|带伞|空气质量|台风|雾霾|预报)/,
  privateOrEmotion: /(我朋友|我同事|我老板|我对象|我男朋友|我女朋友|我老公|我老婆|我妈|我爸|我家人|我是不是|我该不该|我要不要|你觉得|你感觉|你猜|好累|累死|烦死|难受|难过|伤心|开心|生气|委屈|好无聊|陪我|抱抱|在吗|晚安|早安|想你了|喜欢你|心情|emoji|哈哈|呜呜)/,
  creative: /(写一集|写个故事|写故事|编个|编一|改剧情|续写|角色扮演|扮演|小说|段子|分镜|大纲|台词|剧情|下一集|下集|第\s*\d+\s*集)/,
  localTime: /((今天|明天|昨天|现在).{0,3}(几号|星期几|周几|初几|农历|节气|什么日子)|(几号|星期几|周几|初几|什么节气)(了|啊|呀|吗)?[?？]?$)/,
  volatile: /(新闻|消息|事件|热搜|热榜|比赛|比分|赛况|赛程|结果|价格|多少钱|报价|售价|发布|上市|开售|版本|固件|更新|政策|新规|通知|公告|股价|汇率|油价|金价|房价|票房|销量|排名|榜单|航班|机票|高铁|天气|台风|疫情|指数|财报|评测|口碑|上映|定档|官宣|召回|空气质量)/,
  timeSensitive: /(今天|今日|昨天|昨日|昨晚|今晚|明天|本周|这周|最近|近期|目前|现在|当前|最新|今年|刚刚|刚才|实时|live|今儿|这会儿|这几天)/,
  factual: /(是什么|是谁|哪年|哪一年|什么时候|多少钱|多少|哪家|哪个|哪里|哪儿|哪天|到哪|第几|几号|怎么样|如何|为什么|为啥|是不是|有没有|是真的吗|靠谱吗|值得吗|值得买吗|排名|什么价|什么价位|哪些)/,
  asks: /[?？]/,
  opinion: /(你觉得|你认为|你感觉|你猜|你喜欢|该不该|要不要|值不值得|好不好|行不行|怎么看|看法|观点|意见)/,
  chitchat: /^(在吗|在不在|你好|嗨|hi|hello|哈喽|早|早安|晚安|午安|吃了没|吃了吗|干嘛呢|在干嘛|在干啥|忙吗|睡了吗|好的|好吧|嗯|哦|谢谢|辛苦了|哈哈+|我想你了|想你了|抱抱|收到|知道了)[\s!！~～。.？?]*$/i,
  localTimeAsk: /(今天|明天|昨天).{0,3}(几号|星期几|周几|初几|农历|节气)/,
};

const RATIO = { conservative: 0, balanced: 1, high: 2 };

function norm(t) {
  return String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
}

function kindOf(t) {
  if (RE.weather.test(t)) return 'weather';
  const k = policy.inferKind(t);
  if (k === 'hotlist') return 'hotlist';
  if (k === 'weather') return 'weather';
  return 'web';
}

function siteOf(t, kind) {
  if (/(b站|哔哩哔哩|bilibili)/i.test(t)) return 'bilibili';
  if (/(微博|weibo)/i.test(t)) return 'weibo';
  if (/(今日头条|头条)/.test(t)) return 'toutiao';
  return kind === 'hotlist' ? '' : '';
}

function freshFor(t, kind) {
  if (/(去年|前年|以前|过去|当年|最初|最早|曾经|历史)/.test(t)) return 'any';
  if (kind === 'weather') return 'normal';
  if (/(今天|今日|现在|当前|最新|实时|刚刚|刚才|目前|这会儿|今儿)/.test(t)) return 'strict';
  if (/(价格|多少钱|报价|售价|版本|上市|开售|发布|比赛|比分|赛况|汇率|股价|政策|新规|公告|财报|票房|召回)/.test(t)) return 'strict';
  if (/(最近|近期|本周|这周|今年|这几天)/.test(t)) return 'normal';
  return 'normal';
}

/**
 * @param {string} text 用户这句话
 * @param {{ratio?: 'conservative'|'balanced'|'high'}} [opts]
 * @returns {{decision:'must'|'never'|'auto', reason:string, kind?:string, site?:string, fresh?:string}}
 */
function classify(text, opts = {}) {
  const t = norm(text);
  if (!t) return { decision: 'never', reason: 'empty' };
  const ratio = RATIO[opts.ratio] ?? 1;
  const kind = kindOf(t);

  // 1) 明确要求查：必须搜
  if (RE.explicit.test(t)) {
    return { decision: 'must', reason: 'explicit_request', kind, site: siteOf(t, kind), fresh: freshFor(t, kind) };
  }
  // 2) 天气 / 热搜：规则直接判定，必搜
  if (kind === 'weather') {
    return { decision: 'must', reason: 'weather', kind: 'weather', site: '', fresh: freshFor(t, 'weather') };
  }
  if (kind === 'hotlist') {
    return { decision: 'must', reason: 'hotlist', kind: 'hotlist', site: siteOf(t, 'hotlist'), fresh: freshFor(t, 'hotlist') };
  }
  // 3) 本地时间 / 农历：本地算，不搜
  if (RE.localTime.test(t) || RE.localTimeAsk.test(t)) {
    return { decision: 'never', reason: 'local_time' };
  }
  // 4) 闲聊、情绪、私事、观点、创作：不搜
  if (RE.chitchat.test(t)) return { decision: 'never', reason: 'chitchat' };
  if (RE.privateOrEmotion.test(t) || RE.opinion.test(t)) {
    return { decision: 'never', reason: 'personal_or_opinion' };
  }
  if (RE.creative.test(t)) return { decision: 'never', reason: 'creative' };

  const time = RE.timeSensitive.test(t);
  const volatile = RE.volatile.test(t);
  const question = RE.asks.test(t) || RE.factual.test(t) || /(什么|哪些|多少|怎么样|如何|为什么|吗|呢)/.test(t);

  // 5) 时效 / 易变话题 + 问事实：必搜（conservative 档只留显式、天气、热搜）
  if (ratio >= 1 && volatile && (time || question)) {
    return {
      decision: 'must', reason: time ? 'time_sensitive' : 'volatile_topic',
      kind: 'web', site: siteOf(t, 'web'), fresh: freshFor(t, 'web'),
    };
  }
  // 6) 灰区：问句 / 事实句交给路由
  if (ratio >= 1 && (question || /(帮我|想知道|听说|据说|网上|到底|究竟)/.test(t))) {
    return { decision: 'auto', reason: 'ambiguous_fact', kind: 'web', site: siteOf(t, 'web'), fresh: freshFor(t, 'web') };
  }
  // 更积极档：带专名/数字/传闻/求证色彩的陈述也交给路由判断（闲聊/情绪/创作已排除）
  if (ratio >= 2 && /([A-Za-z]{2,}|[0-9]+|听说|据说|网上|真的|假的|求证|是不是|有没有|靠谱|值得|哪|最新|发布)/.test(t)) {
    return { decision: 'auto', reason: 'high_ratio_fact', kind: 'web', site: siteOf(t, 'web'), fresh: freshFor(t, 'web') };
  }
  return { decision: 'never', reason: 'not_needed' };
}

/**
 * 去掉私事、@、电话、链接与请求动词，只留可检索的话题词（≤ maxChars）。
 * 私事类消息在 classify 阶段已判 never，不会走到这里；这里再兜一层。
 */
function sanitizeQuery(text, maxChars = 60) {
  const limit = Math.max(10, Number(maxChars) || 60);
  let s = String(text == null ? '' : text);
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  s = s.replace(/@[^\s，,。.!！?？:：]{1,24}/g, ' ');
  s = s.replace(/1[3-9]\d{9}/g, ' ');
  s = s.replace(/\d{17}[\dXx]/g, ' ');
  s = s.replace(/(?:帮我|请|麻烦|你)?(?:查一下|查一查|查查|查下|搜一下|搜一搜|搜搜|搜下|搜索一下|搜索|查询|百度一下|上网查|联网查|联网搜|找一下|找找)\s*/g, '');
  s = s.replace(/(我的|我家的)/g, ' ');
  s = s.replace(/[，,。.!！?？;；:：、~～]+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.slice(0, limit).trim();
  if (!s) s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, limit);
  return s;
}

/**
 * 回复里有没有“来源/时间/明确说没查到”的痕迹（启发式，用来决定要不要重试补出处）。
 */
function hasCitation(text) {
  const t = String(text == null ? '' : text);
  if (!t) return false;
  // 明确承认没查到/不确定，也算诚实交付
  if (/(查不到|没查到|没搜到|没找到|搜不到|不确定|没有最新|暂时没有|暂无|未能确认|无法确认|说不准|不太确定|没看到最新|没有查到)/.test(t)) return true;
  if (/https?:\/\/|www\./i.test(t)) return true;
  if (/(据.{0,14}(报道|消息|发布|显示|统计|介绍|透露)|来源[:：]|官方(公告|通报|发布|数据|消息)?|新华社|人民网|央视|路透|彭博|微博|B站|哔哩哔哩|头条|日报|晚报|新闻|公告|财报|官网|数据显示|统计显示|截至|报道称|消息称|发布会)/.test(t)) return true;
  if (/(20\d{2}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]|\d{4}-\d{1,2}-\d{1,2}/.test(t)) return true;
  if (/(昨天|前天|昨晚|今早|刚刚|近日|日前)/.test(t)) return true;
  return false;
}

/** fresh 档位对应的“最多接受多少天前”的天数（0 = 不限）。 */
function maxAgeDays(fresh, config = {}) {
  const strict = Number(config.strictDays) > 0 ? Number(config.strictDays) : 7;
  const normal = Number(config.normalDays) > 0 ? Number(config.normalDays) : 30;
  if (fresh === 'strict') return strict;
  if (fresh === 'normal') return normal;
  return 0;
}

/** 给提示词用的新鲜度说明。 */
function freshText(fresh, config = {}) {
  const days = maxAgeDays(fresh, config);
  if (fresh === 'strict') return `时效很紧：优先最近 ${days} 天内的来源，找不到就用最新能查到的并说明日期，别拿旧闻冒充今天`;
  if (fresh === 'normal') return `优先最近 ${days} 天内的来源；旧一点但仍是权威来源的可以用，要标日期`;
  return '不限时间，但历史事实要标年份/日期';
}

/**
 * 需要联网核验时的提示块（给模型看的指令，不是给用户看的）。
 */
function planDirective(plan, config = {}) {
  if (!plan || !plan.need) return '';
  if (plan.unavailable) {
    return '【联网状态】现在没有可用的联网搜索，别假装查过；不知道就直说不确定，别编来源、别编最新消息。';
  }
  const query = plan.query || '（按用户这句话检索）';
  const lines = [
    `【本轮需要联网核验】主题：${query}；${freshText(plan.fresh || 'normal', config)}。`,
    '请先用搜索工具查证再回答（这一步是必须的），然后：',
    '- 回答里自然带来源和时间（如“据 12 月 14 日新华社报道…”），不要编来源；',
    '- 查不到最新、来源冲突或搜索失败，就直说“没查到最新”，不要用记忆硬编；',
    '- 不说“根据搜索结果/经过联网检索”这种机器话，自然说“我刚查了下”。',
  ];
  if (plan.site === 'bilibili') lines.push('- 优先看 B 站站内信息（UP 主更新、简介、评论）。');
  if (plan.site === 'weibo') lines.push('- 优先看微博站内信息（官方号、热搜、原帖）。');
  if (plan.site === 'toutiao') lines.push('- 优先看今日头条站内信息。');
  return lines.join('\n');
}

/** 判定“不用搜”时的轻提示，防止模型为了显得严谨而假装查过。 */
function noSearchDirective(plan) {
  if (!plan || plan.need !== false) return '';
  if (plan.reason === 'disabled') return '【联网状态】联网搜索已关闭；别假装查过，不知道就直说。';
  if (plan.reason === 'native_unavailable') return '【联网状态】当前没有可用的联网搜索；别假装查过，别编最新消息与来源。';
  if (plan.reason === 'explicit_no_search') return '【这题不用联网】直接按你自己的想法答；不确定就说不确定，别假装查过。';
  return '（这题不需要联网：按你已知的或自己的想法直接答；不确定就直说，不用假装查过。）';
}

module.exports = {
  classify,
  sanitizeQuery,
  hasCitation,
  maxAgeDays,
  freshText,
  planDirective,
  noSearchDirective,
  freshFor,
  kindOf,
  siteOf,
  RE,
};
