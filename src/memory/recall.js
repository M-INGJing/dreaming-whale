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
  '哪天生', '哪一天', '几月几号', '出生',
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
  '去', '来', '到', '对', '想', '请', '帮', '帮我', '那', '哪', '平时',
  '第一次', '最早', '很久以前', '很早以前', '很久', '很早', '从前', '当初', '小时候', '那会儿', '那时候',
  '去年', '前年', '最近', '刚刚', '刚才', '前几天', '前两天', '昨天', '昨晚', '今天', '今早', '今晚', '这周', '本周',
  '大前天', '前天', '上上周', '上周', '上个月', '上月', '这个月', '本月',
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
const KEEP_WORDS = new Set(['吉他', '其他', '他们', '她们', '它们', '他人', '他乡', '上学', '上班', '上面', '上去', '上来', '下班', '下面', '下去', '下来', '心里', '身上', '事上', '过敏', '过去', '过年', '过程', '路过', '不过', '了解', '地方', '地图', '地铁', '得意', '着急', '睡着', '看着', '听着', '说着']);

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

/* ------------------------------ 「忘掉」墓碑 ------------------------------ */

// 取「忘掉 xxx」里真正要屏蔽的话题词：去掉“喜欢/一只/养/叫/周末”这类泛词，
// 只留名词性/具体词（“我喜欢芒果”→ 芒果；“我养了一只橘猫叫团子”→ 橘猫、团子）。
const TOMBSTONE_GENERIC = new Set([
  '喜欢', '讨厌', '爱吃', '爱喝', '觉得', '感觉', '知道', '告诉', '说过', '提过', '聊过', '记得', '忘记', '忘掉',
  '答应', '约定', '计划', '打算', '想要', '周末', '今天', '明天', '昨天', '最近', '现在', '当时', '那天',
  '一次', '一只', '一个', '一张', '事情', '东西', '问题', '养', '叫', '名字', '我', '你', '他', '她', '它',
]);

/** 从“要忘掉的话”里挑出墓碑匹配词（强词优先；没有强词才用单字） */
function pickTombstoneTerms(value) {
  const all = contentTokens(value);
  const filtered = all.filter((t) => !TOMBSTONE_GENERIC.has(t));
  const strong = filtered.filter((t) => t.length >= 2);
  if (strong.length) return strong.slice(0, 12);
  const strong2 = all.filter((t) => t.length >= 2);
  if (strong2.length) return strong2.slice(0, 12);
  return (filtered.length ? filtered : all).slice(0, 12);
}

// 「喜欢/讨厌/爱吃/怕/过敏」这类偏好谓词：忘掉“我喜欢芒果”只该藏“喜欢芒果”，
// 不该把“我对芒果过敏”一起藏掉；忘掉“芒果”（没谓词）才是整个话题封杀。
const PRED_WORDS = ['不喜欢', '不爱吃', '喜欢', '讨厌', '爱吃', '害怕', '怕', '过敏'];

/** 从“要忘掉的话”里取偏好谓词（否定优先，避免“不喜欢”被当成“喜欢”） */
function pickPredicates(value) {
  let rest = String(value == null ? '' : value);
  const out = [];
  const add = (p) => { if (!out.includes(p)) out.push(p); };
  for (const [neg, base] of [['不喜欢', '喜欢'], ['不爱吃', '爱吃']]) {
    if (rest.includes(neg)) {
      add(neg);
      rest = rest.split(neg).join(' ');
    }
    void base;
  }
  for (const p of ['喜欢', '讨厌', '爱吃', '害怕', '怕', '过敏']) {
    if (rest.includes(p)) add(p);
  }
  return out;
}

function textHasPredicate(text, pred) {
  const s = String(text == null ? '' : text);
  if (pred === '喜欢') return /(^|[^不])喜欢/.test(s);
  if (pred === '爱吃') return /(^|[^不])爱吃/.test(s);
  if (pred === '怕') return s.includes('怕');
  return s.includes(pred);
}

/** 墓碑的话题词里去掉谓词（“过敏/怕黑/讨厌”），谓词由 preds 单独负责 */
function stripPredicateTerms(terms) {
  return (terms || []).filter((t) => !PRED_WORDS.some((p) => t === p || t.includes(p)));
}

function tombstoneTerms(entry) {
  if (entry && Array.isArray(entry.terms) && entry.terms.length) return entry.terms.map(String).filter(Boolean);
  return stripPredicateTerms(pickTombstoneTerms(entry && entry.text ? entry.text : entry));
}

/** 取 chat 上的墓碑列表 */
function forgottenEntries(chat) {
  const list = chat && chat.meta && Array.isArray(chat.meta.forgotten) ? chat.meta.forgotten : [];
  return list.filter((e) => e && (e.text || (Array.isArray(e.terms) && e.terms.length)));
}

/** 这段文本有没有踩到墓碑（用于 recall / 事件 / 摘要屏蔽） */
function isForgotten(value, entries) {
  const s = String(value == null ? '' : value);
  if (!s || !Array.isArray(entries) || !entries.length) return false;
  for (const e of entries) {
    const preds = (Array.isArray(e.preds) ? e.preds : []).map(String).filter(Boolean);
    const terms = tombstoneTerms(e);
    const strong = terms.filter((t) => t.length >= 2);
    const check = strong.length ? strong : terms;
    const topicHit = check.length ? check.some((t) => t && s.includes(t)) : false;
    if (preds.length) {
      // 有谓词：必须“话题词 + 谓词”同时命中（“喜欢芒果”不误伤“芒果过敏”）
      if (check.length && !topicHit) continue;
      if (preds.some((p) => textHasPredicate(s, p))) return true;
      continue;
    }
    if (topicHit) return true;
  }
  return false;
}

/** 摘要把踩到墓碑的句子整句删掉（不切半句） */
function stripForgotten(value, entries) {
  const s = String(value == null ? '' : value);
  if (!s || !Array.isArray(entries) || !entries.length) return s;
  const parts = s.match(/[^。！？；\n]+[。！？；\n]?/g) || [s];
  return parts.filter((p) => !isForgotten(p, entries)).join('').replace(/\s+/g, ' ').trim();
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

// 时间意图：问“上次/最近/今天”偏好新记录；问“很久以前/第一次/去年”偏好旧记录
const TEMPORAL_OLD = /(很早以前|很久以前|很久|很早|以前|从前|当初|最早|第一次|小时候|那会儿|那时候|去年|前年)/;
const TEMPORAL_RECENT = /(上次|最近|刚刚|刚才|前几天|前两天|昨天|昨晚|今天|今早|今晚|这周|本周)/;

// 精确时间窗口：问“上周/上个月/去年/昨天/今天…”时只翻那个窗口里的记录（窗口内没有就老实空）
function startOfLocalDay(ts) {
  const d = new Date(Number(ts) || Date.now());
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function timeRangeOf(value, now = Date.now()) {
  const s = String(value == null ? '' : value);
  const d = new Date(Number(now) || Date.now());
  const today = startOfLocalDay(d.getTime());
  const weekStart = today - ((d.getDay() + 6) % 7) * DAY_MS; // 周一为一周开始
  const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const nextMonth = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  const yearStart = new Date(d.getFullYear(), 0, 1).getTime();
  const rules = [
    ['大前天', today - 3 * DAY_MS, today - 2 * DAY_MS],
    ['前天', today - 2 * DAY_MS, today - DAY_MS],
    ['昨天', today - DAY_MS, today],
    ['今天', today, today + DAY_MS],
    ['上上周', weekStart - 14 * DAY_MS, weekStart - 7 * DAY_MS],
    ['上周', weekStart - 7 * DAY_MS, weekStart],
    ['这周', weekStart, weekStart + 7 * DAY_MS],
    ['本周', weekStart, weekStart + 7 * DAY_MS],
    ['上个月', new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(), monthStart],
    ['上月', new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(), monthStart],
    ['这个月', monthStart, nextMonth],
    ['本月', monthStart, nextMonth],
    ['前年', new Date(d.getFullYear() - 2, 0, 1).getTime(), new Date(d.getFullYear() - 1, 0, 1).getTime()],
    ['去年', new Date(d.getFullYear() - 1, 0, 1).getTime(), yearStart],
  ];
  for (const [label, from, to] of rules) {
    if (s.includes(label)) return { label, from, to };
  }
  return null;
}

// 追问/指代：没有具体话题时借最近两条 user 消息的话题；有具体话题（“那狗呢”）时不借，免得被上一句带偏
const FOLLOWUP_RE = /(?:它|他|她|这只|那只|这个|那个|这件|那件|这事|那事|上面|刚才说|你刚说|你说的那)|^(?:那|还有|然后|后来|那件事?|那个人?).{0,12}(?:呢|吗|怎么样|叫什么|是什么|后来)/;
const GENERIC_MAIN = new Set([
  '事', '事情', '东西', '名字', '叫', '叫啥', '叫什么', '怎么样', '如何', '然后', '后来', '上面', '刚才',
  '那件', '这件', '这事', '那事', '话', '人', '那个', '这个',
  '做', '做啥', '做什么', '干什么', '干', '干嘛', '干吗', '忙', '忙啥', '忙什么', '啥', '点啥', '去干嘛',
]);
const GENERIC_CHARS = new Set(['名', '字', '叫', '事', '情', '东', '西', '然', '后', '来', '上', '面', '话', '人', '啥', '哪', '怎', '么', '样', '干', '做', '忙', '点']);
function isGenericMain(main) {
  if (!main || !main.length) return true;
  // 单字里有具体话题（“狗/猫/辣”）就不算泛泛问句，不能借上一句的话题
  if (main.some((t) => t.length === 1 && !GENERIC_CHARS.has(t))) return false;
  const strong = main.filter((t) => t.length >= 2);
  if (strong.length) return strong.every((t) => GENERIC_MAIN.has(t));
  return main.every((t) => GENERIC_CHARS.has(t));
}

/** 有具体话题时，把“叫什么/名字/然后”这类问句词从 main 里去掉：
 *  “那只狗叫什么名字”→ main 只剩 狗，避免“名字/叫”把猫的旧话也匹配进来。 */
function stripGenericMain(main) {
  if (!main || !main.length) return main;
  const hasTopic = main.some((t) => (t.length >= 2 ? !GENERIC_MAIN.has(t) : !GENERIC_CHARS.has(t)));
  if (!hasTopic) return main;
  const kept = main.filter((t) => (t.length >= 2 ? !GENERIC_MAIN.has(t) : !GENERIC_CHARS.has(t)));
  return kept.length ? kept : main;
}

/**
 * 分析当前这句话要回忆什么。
 * - 明确的回忆信号（还记得/上次/之前/哪天生…）→ force，放宽阈值；
 * - 当前句只有“还记得吗/那件事”这种空话题时，把最近两条 user 消息的话题接上（fromRecent）；
 * - 同义/换说法：可用 expansions 注入同义词/别名（词典或 LLM 扩词）。
 * @returns {{force:boolean, main:string[], strong:string[], weights:Map<string,number>, skip:boolean, raw:string, fromRecent:boolean, expansion:string[], expansionStrong:string[], expansionSource:string}}
 */
function analyzeQuery(text, { recentTexts = [], expansions = null, expansionSource = '', now = Date.now() } = {}) {
  const raw = String(text == null ? '' : text).trim();
  const timeRange = timeRangeOf(raw, now);
  const followup = !CHITCHAT.test(raw) && FOLLOWUP_RE.test(raw);
  const force = CUE_WORDS.some((w) => raw.includes(w)) || followup;
  let temporal = TEMPORAL_OLD.test(raw) ? 'old' : (TEMPORAL_RECENT.test(raw) ? 'recent' : 'any');
  if (timeRange) temporal = 'any'; // 精确时间窗口接管，不再做 30 天 old/recent 分侧
  const recentUser = (recentTexts || []).filter(Boolean).slice(-2);
  const recentCtx = contentTokens(recentUser.join(' '));
  // 追问兜底优先只看“上一句”：上一句有话题就借上一句；上一句是“今天好累啊”这种没话题的，才回退到最近两条
  const latestCtx = contentTokens(recentUser.length ? recentUser[recentUser.length - 1] : '');
  // “那狗呢/那只狗叫什么/那件事呢”：指代词头不参与匹配，否则 main 里会多出“那狗/那只/这周”把真话题挡住
  const mainRaw = raw.replace(/(?:那|这)(?:只|个|件|条|位)/g, ' ').replace(/^(?:那|这)/, ' ');
  const main = contentTokens(mainRaw);
  // “我是哪天生来着”“出生在哪个城市”：提示词本身就是话题（剔掉后只剩单字/空）→ 用词典扩词当 main，
  // 否则单字“生”会把所有带“生”的旧消息都翻出来。
  if (force && !main.filter((t) => t.length >= 2).length) {
    const lexRaw = lexiconExpansions(raw, { fromRecent: false });
    if (lexRaw.length && (!main.length || /哪天生|出生|几月几号/.test(raw))) {
      main.length = 0;
      for (const term of lexRaw) {
        for (const tok of contentTokens(term)) if (!main.includes(tok)) main.push(tok);
      }
    }
  }
  const genericMain = isGenericMain(main);
  const rangeOnly = Boolean(timeRange) && genericMain; // “去年去了哪/上上周做了什么”：只按时间窗翻，不需要话题词
  const weights = new Map();
  let fromRecent = false;
  // “你还记得吗/那件事呢/它叫什么名字”这种没带具体话题的：借最近两条 user 的话题（强词最多 6 个）；
  // “那狗呢”带了具体话题“狗”，不借上一句的猫；有明确时间窗时也不借（别把最近的话题带进“上周”）。
  if (force && !timeRange && genericMain) {
    const ctxPool = latestCtx.length ? latestCtx : recentCtx;
    if (ctxPool.length) {
      const strongCtx = ctxPool.filter((t) => t.length >= 2);
      const pick = (strongCtx.length ? strongCtx : ctxPool).slice(-6);
      for (const t of pick) if (!main.includes(t)) main.push(t);
      fromRecent = true;
    }
  }
  // 有具体话题时去掉泛问句词（“那狗叫什么名字”→ 只留 狗）；它叫什么名字（无话题）则保留，等 recent 兜底补话题
  const cleanedMain = stripGenericMain(main);
  main.length = 0;
  main.push(...cleanedMain);
  for (const t of main) weights.set(t, Math.max(weights.get(t) || 0, t.length >= 2 ? 2.0 : 0.7));
  // 最近两条只做轻微消歧，权重远低于当前这句
  for (const t of recentCtx) if (!weights.has(t)) weights.set(t, t.length >= 2 ? 0.45 : 0.15);
  const strong = main.filter((t) => t.length >= 2);
  // 时间窗查询：没强词（“昨天吃什么”）或只有泛词（“上上周做了什么/去年去了哪”）也要能翻；
  // rangeOnly 时不看话题命中，窗口内都算候选。
  const finalForce = force || rangeOnly || Boolean(timeRange && !strong.length);
  let skip = false;
  if (CHITCHAT.test(raw)) skip = true;
  else if (!main.length && !rangeOnly) skip = true;
  else if (!finalForce && !strong.length) skip = true;
  let out = { force: finalForce, cueForce: force, followup, rangeOnly, main, strong, weights, skip, raw, fromRecent, temporal, timeRange, expansion: [], expansionStrong: [], expansionSource: '' };
  if (!skip && expansions) {
    const terms = Array.isArray(expansions) ? expansions : (expansions.terms || []);
    out = applyExpansions(out, terms, expansionSource || (expansions && expansions.source) || 'external');
  }
  return out;
}

function strongHits(docTokens, strong) {
  const set = new Set(docTokens);
  let n = 0;
  for (const t of strong || []) if (t.length >= 2 && set.has(t)) n += 1;
  return n;
}

/**
 * 多话题复合问句拆分：“还记得我养了什么猫、喜欢吃什么、生日是哪天吗”→ 3 个话题。
 * 只在至少两个片段各自有实词（≥2 字）时才拆；单话题/带“别忘了”等尾巴不拆。
 */
function splitQueryParts(query) {
  const raw = String(query == null ? '' : query).trim();
  if (!raw) return [];
  const pieces = raw
    .split(/[，,、；;]+|(?:还有|以及|另外|顺便问问|顺便|再问问|再问一下)/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (pieces.length < 2) return [];
  const meaningful = pieces.filter((p) => {
    if (!p || CHITCHAT.test(p)) return false;
    if (/^(?:别忘了|别忘记|要记得|记得|拜托|谢谢|好吗|行吗|可以吗|求你了)[^，,。.!！?？]{0,4}$/.test(p)) return false;
    if (/哪天生|出生|几月几号/.test(p)) return true;
    return contentTokens(p).some((t) => t.length >= 2);
  });
  return meaningful.length >= 2 ? meaningful : [];
}

/* ------------------------------ 回忆扩词（同义/换说法） ------------------------------ */

// 词典扩词：零延迟、离线可用；LLM 扩词（可选）负责词典覆盖不到的说法
const EXPANSION_RULES = [
  [/宠物|鹦鹉|兔子|仓鼠|毛孩子|小动物|养了.*(?:鸟|鱼|龟)/, ['宠物', '鹦鹉', '兔子', '仓鼠', '鸟', '猫', '狗', '毛']],
  [/猫|橘猫|猫粮|主子/, ['猫', '橘猫', '宠物', '猫粮', '毛', '猫咪']],
  [/狗|遛狗|狗粮/, ['狗', '遛狗', '狗粮', '宠物', '毛', '狗子']],
  [/喝|饮料|奶茶|咖啡|啤酒|红酒|白酒|冰美式|拿铁|茶/, ['喝', '饮料', '奶茶', '咖啡', '茶', '酒', '冰美式', '拿铁']],
  [/运动|爬山|跑步|健身|游泳|篮球|足球|羽毛球|徒步|锻炼/, ['运动', '爬山', '跑步', '健身', '游泳', '篮球', '足球', '羽毛球', '徒步', '锻炼']],
  [/工作|上班|打工|公司|同事|老板|职业|加班|下班|辞职|实习/, ['工作', '上班', '公司', '老板', '同事', '打工', '加班', '下班', '辞职', '职业']],
  [/生日|出生|哪天生|几号|属相/, ['生日', '出生', '几月', '属相', '蛋糕']],
  [/吃|口味|爱吃|零食|水果|食物|外卖|做饭|菜|饭|饿|味道/, ['口味', '味道', '爱吃', '番茄', '酸甜', '火锅', '烤肉', '炒饭', '外卖', '零食', '水果', '食物', '辣', '甜', '酸', '菜', '吃']],
  [/学校|大学|专业|毕业|上学|考研|考试|备考|学习|复习|老师|同学|成绩|分数/, ['学校', '大学', '专业', '毕业', '考研', '考试', '复习', '学习', '老师', '同学', '成绩']],
  [/过敏|忌口|忌食|不能吃|吃不了|不舒服|吃坏/, ['过敏', '忌口', '忌食', '配料', '花生', '海鲜', '药']],
  [/身体|生病|医院|体检|复查|感冒|头疼|发烧|药/, ['身体', '生病', '医院', '体检', '复查', '感冒', '头疼', '发烧', '药']],
  [/答应|约定|承诺|约了|约好|见面|陪|计划|打算|周末/, ['答应', '约定', '承诺', '见面', '陪', '周末', '计划', '打算']],
  [/家人|妹妹|姐姐|哥哥|弟弟|妈妈|爸爸|父母|家里|亲戚/, ['家人', '妹妹', '妈妈', '爸爸', '父母', '家里', '亲戚']],
  [/住在|住哪|住处|住址|城市|搬家|老家|小区|租房|室友|回家|住宅|新家|房子/, ['住', '家', '城市', '搬家', '搬', '新家', '房子', '老家', '小区', '租房', '室友']],
  [/吉他|乐器|音乐|歌|唱|练|乐队/, ['吉他', '乐器', '音乐', '歌', '唱', '乐队', '练']],
  [/出差|旅行|旅游|去哪|外地|办事|高铁|机票|成都/, ['出差', '旅行', '旅游', '成都', '高铁', '机票', '外地', '办事']],
  [/游戏|打游戏|开黑|副本|直播|LOL|玩什么|玩啥|在玩|去玩/, ['游戏', '玩', '开黑', '直播', 'LOL', '副本']],
  [/剧|动画|视频|电影|综艺|B站|追番|分镜|第1集|第2集|发布/, ['剧', '动画', '视频', '电影', '综艺', 'B站', '追番', '分镜', '第1集', '第2集', '发布']],
  [/喜欢|爱好|兴趣|习惯|爱做/, ['喜欢', '爱好', '兴趣', '习惯']],
  [/名字|叫什么|叫啥|称呼|昵称|外号|小名/, ['昵称', '称呼', '外号', '小名', '叫啥']],
  [/梦想|愿望|计划|打算|目标|未来|想做什么/, ['梦想', '愿望', '计划', '打算', '目标', '未来']],
  [/钱|工资|收入|花钱|买|消费|贵/, ['钱', '工资', '收入', '花钱', '买', '消费', '贵']],
  [/长什么样|样子|外貌|头发|眼睛|高|矮|胖|瘦/, ['头发', '眼睛', '样子', '外貌', '高', '矮', '胖', '瘦']],
];

// 扩词里不要的泛词（否则“生日”会被扩出“日期”，翻到“聊日期与明天安排”）
const EXPANSION_STOP = new Set(['日期', '时间', '事情', '东西', '内容', '话题', '聊天', '记录', '那天', '最近', '以前', '之前', '当时', '生活', '情况', '回忆', '旧事', '过去', '对话', '信息', '细节', '记忆', '问过', '说过', '提过', '今天', '明天', '昨天', '现在', '偏好', '不吃', '能吃', '不能吃', '吃不了', '喜欢吃什么', '吃什么']);

/** 词典扩词：只从当前这句（或它借来的最近话题）里找触发词，返回补充检索词。
 *  多条规则同时命中时轮流取词（“吃什么东西会不舒服”→ 食物词 + 过敏词都能带上，
 *  不会被排在前面的食物词把名额占光）。 */
function lexiconExpansions(query, { fromRecent = false, recentTexts = [], maxTerms = LIMITS.recallExpandMaxTerms || 12 } = {}) {
  const text = fromRecent ? `${query} ${(recentTexts || []).slice(-2).join(' ')}` : String(query || '');
  const groups = [];
  for (const [re, terms] of EXPANSION_RULES) {
    if (re.test(text)) groups.push(terms);
  }
  const out = [];
  let round = 0;
  while (out.length < maxTerms && groups.some((g) => round < g.length)) {
    for (const g of groups) {
      if (round >= g.length) continue;
      const t = g[round];
      if (!EXPANSION_STOP.has(t) && !out.includes(t)) out.push(t);
      if (out.length >= maxTerms) break;
    }
    round += 1;
  }
  return out;
}

/** 外部扩词（LLM）和某个子话题有没有词面关联：多话题时用来把其他话题的扩词挡在子话题外 */
function expansionRelevant(term, tokenSet) {
  const toks = contentTokens(String(term == null ? '' : term));
  if (!toks.length) return false;
  const strong = toks.filter((t) => t.length >= 2);
  if (strong.length) {
    // 只拿强词比：别让“宠物”里的单字“物”把“喜欢的食物”误判成相关
    for (const t of strong) {
      if (tokenSet.has(t)) return true;
      for (const p of tokenSet) {
        if (p.length >= 2 && (p.includes(t) || t.includes(p))) return true;
      }
    }
    return false;
  }
  return toks.some((t) => tokenSet.has(t));
}

/** 把扩词并进分析结果：权重低于原查询（1.25 / 0.55）；原查询已有的词不重复加 */
function applyExpansions(analysis, terms = [], source = 'external') {
  if (!analysis || analysis.skip || !Array.isArray(terms) || !terms.length) return analysis;
  const weights = new Map(analysis.weights);
  const expansion = [];
  const seen = new Set();
  for (const term of terms) {
    for (const t of contentTokens(String(term == null ? '' : term))) {
      if (!t || t.length > 12 || seen.has(t)) continue;
      if (t.length >= 2 && analysis.strong.includes(t)) continue;
      if (EXPANSION_STOP.has(t)) continue;
      seen.add(t);
      expansion.push(t);
      if (!weights.has(t)) weights.set(t, t.length >= 2 ? 1.25 : 0.55);
    }
  }
  if (!expansion.length) return analysis;
  return {
    ...analysis,
    weights,
    expansion,
    expansionStrong: expansion.filter((t) => t.length >= 2),
    expansionSource: source || analysis.expansionSource || 'external',
  };
}

const EXPANSION_SYSTEM = [
  '你在帮「长期记忆检索」扩词。用户可能用换说法、代词或口语问以前聊过的事。',
  '请把这句话改写成 4~8 个用于检索旧聊天记录的关键词：覆盖同义词、别名、上位/下位词、具体名词。',
  '只输出 JSON 数组，例如 ["橘猫","团子","猫","宠物"]；不要解释、不要代码块。',
  '不要输出“事情/东西/日期/聊天记录/之前”这类泛词；不确定的词不要编。',
].join('\n');

const EXPANSION_CACHE = new Map();
const EXPANSION_CACHE_MAX = 200;
const EXPANSION_CACHE_TTL = 30 * 60 * 1000;

function _clearExpansionCache() { EXPANSION_CACHE.clear(); }

function parseExpansionTerms(raw) {
  const s = String(raw == null ? '' : raw);
  const m = s.match(/\[[\s\S]*?\]/);
  if (!m) return [];
  let arr;
  try { arr = JSON.parse(m[0]); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    const t = String(x == null ? '' : x).replace(/[\s"'“”]+/g, '').slice(0, 16);
    if (!t || t.length < 1 || EXPANSION_STOP.has(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length >= (LIMITS.recallExpandMaxTerms || 8)) break;
  }
  return out;
}

function mergeExpansionTerms(a, b, max = LIMITS.recallExpandMaxTerms || 8) {
  const out = [];
  for (const t of [...(a || []), ...(b || [])]) {
    const v = String(t == null ? '' : t).trim();
    if (!v || out.includes(v)) continue;
    out.push(v);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 扩词（词典 + 可选 LLM）。LLM 只在：明确想旧事（force）且没词，或调用方显式要求时调用；
 * 超时/失败/返回非 JSON 都静默退回词典结果；结果按 chatId+query 缓存 30 分钟。
 * @returns {Promise<{terms:string[], lexicon:string[], llm:boolean, source:string, cached?:boolean, error?:string, elapsedMs:number}>}
 */
async function expandQuery({ llm = null, chatId = '', query = '', recentTexts = [], analysis = null, timeoutMs = LIMITS.recallExpandTimeoutMs || 1200, allowAny = false } = {}) {
  const started = Date.now();
  const info = analysis || analyzeQuery(query, { recentTexts });
  const lex = lexiconExpansions(query, { fromRecent: info.fromRecent, recentTexts });
  const base = { terms: [...lex], lexicon: lex, llm: false, source: lex.length ? 'lexicon' : '', elapsedMs: 0 };
  if (info.skip) return { ...base, terms: [], skipped: true, elapsedMs: Date.now() - started };
  if (!llm || llm.isMock || typeof llm.complete !== 'function') return { ...base, elapsedMs: Date.now() - started };
  // 默认只对「明确想旧事」或「当前句没有强词」的消息花一次模型调用；普通闲聊只走词典
  if (!allowAny && !info.force && info.strong.length) return { ...base, elapsedMs: Date.now() - started };
  const cacheKey = `${chatId || ''}|${String(query || '').replace(/\s+/g, ' ').trim().slice(0, 80)}`;
  const hit = EXPANSION_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.at < EXPANSION_CACHE_TTL) {
    return { ...base, terms: mergeExpansionTerms(hit.terms, lex), llm: true, source: 'cache', cached: true, elapsedMs: Date.now() - started };
  }
  let timer = null;
  let aborted = false;
  try {
    const controller = new AbortController();
    const recent = (recentTexts || []).filter(Boolean).slice(-2).map((t) => String(t).replace(/\s+/g, ' ').slice(0, 80));
    const prompt = `这句话：${String(query).slice(0, 120)}${recent.length ? '\n最近在聊：' + recent.join(' / ') : ''}\n只输出 JSON 数组。`;
    const call = llm.complete({
      system: EXPANSION_SYSTEM,
      turns: [{ role: 'user', content: prompt }],
      maxTokens: 120,
      thinking: false,
      signal: controller.signal,
    });
    if (call && typeof call.catch === 'function') call.catch(() => {});
    const raw = await Promise.race([
      call,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          aborted = true;
          try { controller.abort(); } catch { /* ignore */ }
          const err = new Error('expansion timeout');
          err.code = 'timeout';
          reject(err);
        }, Math.max(300, Number(timeoutMs) || LIMITS.recallExpandTimeoutMs || 1200));
      }),
    ]);
    const terms = parseExpansionTerms(raw);
    if (terms.length) {
      EXPANSION_CACHE.set(cacheKey, { terms, at: Date.now() });
      if (EXPANSION_CACHE.size > EXPANSION_CACHE_MAX) EXPANSION_CACHE.delete(EXPANSION_CACHE.keys().next().value);
    }
    return {
      terms: mergeExpansionTerms(terms, lex),
      lexicon: lex,
      llm: terms.length > 0,
      source: terms.length ? 'llm' : (lex.length ? 'lexicon' : ''),
      error: terms.length ? '' : 'empty',
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ...base,
      error: String((err && err.message) || err).slice(0, 120),
      timeout: Boolean(aborted || (err && err.code === 'timeout')),
      elapsedMs: Date.now() - started,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 旧对话原文回忆：在 chat.messages 里按话题找原话（排除 recent 窗口与媒体描述）。
 * @returns {Array<{seq:number, seqs:number[], date:string, ts:number, score:number, relevance:number, lines:Array<{who:string,text:string}>, text:string}>}
 */
function recallMessages(chat, { query, analysis, excludeSeqs = new Set(), now = Date.now(), topK = LIMITS.recallMessageTopK, force = false, forgotten = [] } = {}) {
  const messages = Array.isArray(chat && chat.messages) ? chat.messages : [];
  if (!messages.length || !analysis || analysis.skip) return [];
  const strong = (analysis.strong || []).filter((t) => t.length >= 2);
  const expStrong = (analysis.expansionStrong || []).filter((t) => t.length >= 2);
  const mainTokens = analysis.main || [];
  const rangeOnly = Boolean(analysis.rangeOnly);
  const docs = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (excludeSeqs.has(Number(m.seq))) continue;
    const text = String(m.text || '').trim();
    if (text.length < 4 || isMedia(text)) continue;
    if (isForgotten(text, forgotten)) continue; // 明确「忘掉」的话题不再翻出来
    if (m.role === 'assistant' && text.length < 8) continue; // “嗯嗯”“早点休息”这类短应答不当回忆目标
    if (/^（(?:已隐藏|图片|表情|语音)/.test(text)) continue;
    const dt = contentTokens(text);
    if (!dt.length) continue;
    // 有 ≥2 字的实词时，必须命中至少一个（单字「生/日/上」不算数），防止“生日”翻出“今日运势”；
    // 原查询没命中但扩词命中也可以（换说法/同义词），后面按“扩展命中”折价。
    const origHits = strong.length ? strongHits(dt, strong) : 0;
    const expHits = expStrong.length ? strongHits(dt, expStrong) : 0;
    const origAny = mainTokens.some((t) => dt.includes(t));
    const gateOk = rangeOnly || (strong.length ? (origHits >= 1 || expHits >= 1) : (origAny || expHits >= 1));
    if (!gateOk) continue;
    docs.push({ idx: i, m, seq: Number(m.seq) || 0, ts: Number(m.ts) || 0, text, dt, origHits, expHits, origAny });
  }
  if (!docs.length) return [];
  const scores = bm25OnTokens(docs.map((d) => d.dt), analysis.weights);
  const maxBm = Math.max(...scores, 0.0001);
  const minScore = force ? Math.max(0.24, LIMITS.recallMessageMinScore - 0.1) : LIMITS.recallMessageMinScore;
  const minRel = force ? 0.12 : 0.25;
  const scored = [];
  for (let i = 0; i < docs.length; i += 1) {
    const d = docs[i];
    let relevance = rangeOnly ? 1 : Math.min(1, scores[i] / maxBm);
    // 只靠扩词命中（原查询强词没中）：折价，别把“同义词沾边”的旧话顶到真命中前面
    if (!rangeOnly) {
      const expansionOnly = strong.length ? (d.origHits < 1 && d.expHits >= 1) : (!d.origAny && d.expHits >= 1);
      if (expansionOnly) relevance *= 0.82;
      if (relevance < minRel) continue;
    }
    const temporal = analysis.temporal || 'any';
    const rec = temporal === 'old'
      ? 1 - recencyBoost(d.ts, now, 60)
      : recencyBoost(d.ts, now, temporal === 'recent' ? 14 : (LIMITS.recallHalfLifeDays || 30));
    const imp = Math.min(1, (d.m.role === 'user' ? 0.8 : 0.65) + (IMPORTANT.test(d.text) ? 0.2 : 0));
    const recW = temporal === 'any' ? 0.14 : 0.22;
    const impW = temporal === 'any' ? 0.14 : 0.10;
    const score = (1 - recW - impW) * relevance + recW * rec + impW * imp;
    if (score < minScore) continue;
    scored.push({ d, score, relevance });
  }
  scored.sort((a, b) => b.score - a.score);
  // 时间意图：有“另一边”的候选时，只留用户问的那一侧（问“很早以前”不把最近的翻出来；问“上次/最近”不翻旧账）
  let pool = scored;
  const temporal = analysis.temporal || 'any';
  if (analysis.timeRange && Number.isFinite(analysis.timeRange.from) && Number.isFinite(analysis.timeRange.to)) {
    // 明确时间窗口（上周/上个月/去年/昨天/今天…）：只翻窗口里的；窗口里没有就返回空，不拿别的时段凑
    const { from, to } = analysis.timeRange;
    pool = scored.filter((c) => c.d.ts >= from && c.d.ts < to);
    if (!pool.length) return [];
  } else if (temporal === 'old' || temporal === 'recent') {
    const side = scored.filter((c) => {
      const age = Math.max(0, (now - c.d.ts) / DAY_MS);
      return temporal === 'old' ? age >= 30 : age <= 30;
    });
    if (side.length) pool = side;
  }
  const picked = [];
  for (const cand of pool) {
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
      // 时间窗查询：邻居也必须在窗口里，别把“上周”的块里混进昨天/更早的消息
      if (off !== 0 && analysis.timeRange && Number.isFinite(analysis.timeRange.from) && Number.isFinite(analysis.timeRange.to)) {
        const mts = Number(m.ts) || 0;
        if (mts < analysis.timeRange.from || mts >= analysis.timeRange.to) continue;
      }
      const t = String(m.text || '').trim();
      if (off !== 0 && (isMedia(t) || t.length < 3 || /^（(?:已隐藏|图片|表情|语音)/.test(t))) continue;
      if (isForgotten(t, forgotten)) continue; // 邻居也不带出被忘掉的话题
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
function recallEpisodes(chat, { analysis, excludeIds = new Set(), now = Date.now(), topK = LIMITS.recallEpisodeTopK, force = false, forgotten = [] } = {}) {
  if (!analysis || analysis.skip) return [];
  const entries = episodeCandidates(chat).filter((ep) => {
    if (!ep || !ep.id || excludeIds.has(ep.id) || !(ep.summary || ep.title)) return false;
    const allText = [ep.title, ep.summary, ...(ep.keywords || [])].join(' ');
    return !isForgotten(allText, forgotten);
  });
  if (!entries.length) return [];
  const docs = entries.map((ep) => contentTokens([ep.title, ep.summary, ...(ep.keywords || [])].filter(Boolean).join(' ')));
  const bm = bm25OnTokens(docs, analysis.weights);
  const maxBm = Math.max(...bm, 0.0001);
  const minScore = force ? 0.22 : (LIMITS.recallEpisodeMinScore || 0.3);
  const strong = (analysis.strong || []).filter((t) => t.length >= 2);
  const expStrong = (analysis.expansionStrong || []).filter((t) => t.length >= 2);
  const mainTokens = analysis.main || [];
  const rangeOnly = Boolean(analysis.rangeOnly);
  const scored = [];
  for (let i = 0; i < entries.length; i += 1) {
    const ep = entries[i];
    const dt = docs[i];
    const origHits = strong.length ? strongHits(dt, strong) : 0;
    const expHits = expStrong.length ? strongHits(dt, expStrong) : 0;
    const origAny = mainTokens.some((t) => dt.includes(t));
    const gateOk = rangeOnly || (strong.length ? (origHits >= 1 || expHits >= 1) : (origAny || expHits >= 1));
    if (!gateOk) continue;
    let rel = rangeOnly ? 1 : Math.min(1, bm[i] / maxBm);
    if (!rangeOnly) {
      const expansionOnly = strong.length ? (origHits < 1 && expHits >= 1) : (!origAny && expHits >= 1);
      if (expansionOnly) rel *= 0.82;
      if (rel < 0.2) continue;
    }
    const ts = Number(ep.at) || Date.parse(`${ep.date || ''}T00:00:00`) || 0;
    const temporal = analysis.temporal || 'any';
    const rec = ts
      ? (temporal === 'old' ? 1 - recencyBoost(ts, now, 90) : recencyBoost(ts, now, temporal === 'recent' ? 20 : (LIMITS.recallEpisodeHalfLifeDays || 45)))
      : 0;
    const recW = temporal === 'any' ? 0.2 : 0.28;
    const score = (1 - recW) * rel + recW * rec;
    if (score < minScore) continue;
    scored.push({ ep, score, ts });
  }
  scored.sort((a, b) => b.score - a.score);
  let pool = scored;
  const temporal = analysis.temporal || 'any';
  if (analysis.timeRange && Number.isFinite(analysis.timeRange.from) && Number.isFinite(analysis.timeRange.to)) {
    const { from, to } = analysis.timeRange;
    pool = scored.filter((c) => c.ts >= from && c.ts < to);
    if (!pool.length) return [];
  } else if (temporal === 'old' || temporal === 'recent') {
    const side = scored.filter((c) => {
      const age = Math.max(0, (now - c.ts) / DAY_MS);
      return temporal === 'old' ? age >= 30 : age <= 30;
    });
    if (side.length) pool = side;
  }
  const picked = [];
  for (const cand of pool) {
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
function buildRecallBlock({ chat, query, recentTexts = [], excludeSeqs = new Set(), excludeEpisodeIds = new Set(), now = Date.now(), budgetTokens = 0, activeTopic = '', forgotten = null, expansions = null } = {}) {
  const started = Date.now();
  const ctx = [activeTopic, ...(recentTexts || [])].filter(Boolean);
  const tomb = Array.isArray(forgotten) ? forgotten : forgottenEntries(chat);
  const budget = Math.max(0, Math.round(Number(budgetTokens) || 0));
  const extTerms = Array.isArray(expansions) ? expansions : ((expansions && expansions.terms) || []);
  const extSource = (expansions && expansions.source) || '';
  const maxTerms = LIMITS.recallExpandMaxTerms || 12;
  const parts = splitQueryParts(query);
  let analysis;
  let messages = [];
  let episodes = [];

  if (parts.length >= 2 && budget > 0) {
    // 多话题：每个话题各自检索（词典扩词按话题走，LLM 扩词共用），再合并去重；每个话题各留配额，避免一个话题吃光 topK
    const analyses = [];
    const msgMap = new Map();
    const epMap = new Map();
    for (const part of parts) {
      let pa = analyzeQuery(part, { recentTexts: ctx, now });
      if (pa.skip) continue;
      const lex = lexiconExpansions(part, { fromRecent: pa.fromRecent, recentTexts: ctx });
      // 多话题：LLM 扩词是整句的（猫/吃/生日混在一起）。有词典扩词的子话题只取和它词面相关的
      // 外部扩词，避免“生日/口味”等把猫的原文挤出 top2；没词典扩词的子话题（全靠 LLM）保留全部。
      let extForPart = extTerms;
      if (lex.length && extTerms.length) {
        const partTokens = new Set(contentTokens(part));
        for (const t of lex) for (const tok of contentTokens(t)) partTokens.add(tok);
        extForPart = extTerms.filter((term) => expansionRelevant(term, partTokens));
      }
      const terms = mergeExpansionTerms(extForPart, lex, maxTerms);
      if (terms.length) pa = applyExpansions(pa, terms, extSource || (extTerms.length ? 'external' : 'lexicon'));
      analyses.push(pa);
      for (const m of recallMessages(chat, { query: part, analysis: pa, excludeSeqs, now, topK: Math.min(2, LIMITS.recallMessageTopK || 3), force: pa.force, forgotten: tomb })) {
        const prev = msgMap.get(m.seq);
        if (!prev || prev.score < m.score) msgMap.set(m.seq, m);
      }
      for (const ep of recallEpisodes(chat, { analysis: pa, excludeIds: excludeEpisodeIds, now, topK: 1, force: pa.force, forgotten: tomb })) {
        const prev = epMap.get(ep.id);
        if (!prev || prev.score < ep.score) epMap.set(ep.id, ep);
      }
    }
    if (!analyses.length) {
      return { block: '', tokens: 0, episodes: [], messages: [], analysis: { force: false, main: [], skip: true, strong: [], expansion: [], expansionSource: '', fromRecent: false, temporal: 'any', multiTopic: parts }, elapsedMs: 0 };
    }
    const mergeUniq = (key) => {
      const out = [];
      for (const a of analyses) for (const t of (a[key] || [])) if (!out.includes(t)) out.push(t);
      return out;
    };
    const temporal = analyses.map((a) => a.temporal).find((t) => t && t !== 'any') || 'any';
    analysis = {
      force: analyses.some((a) => a.force),
      main: mergeUniq('main'), strong: mergeUniq('strong'), weights: analyses[0].weights,
      skip: false, raw: String(query == null ? '' : query), fromRecent: analyses.some((a) => a.fromRecent), temporal,
      followup: analyses.some((a) => a.followup), rangeOnly: analyses.some((a) => a.rangeOnly),
      timeRange: analyses.map((a) => a.timeRange).find(Boolean) || null,
      expansion: mergeUniq('expansion'), expansionStrong: mergeUniq('expansionStrong'),
      expansionSource: analyses.map((a) => a.expansionSource).find(Boolean) || '',
      multiTopic: parts,
    };
    episodes = [...epMap.values()].sort((a, b) => b.score - a.score).slice(0, Math.max(2, LIMITS.recallEpisodeTopK || 2));
    messages = [...msgMap.values()].sort((a, b) => b.score - a.score).slice(0, 5).sort((a, b) => a.ts - b.ts);
  } else {
    analysis = analyzeQuery(query, { recentTexts: ctx, now });
    const baseEmpty = { block: '', tokens: 0, episodes: [], messages: [], analysis, elapsedMs: 0 };
    if (analysis.skip) return baseEmpty;
    // 词典扩词（零延迟）；外部（LLM/调用方）扩词再合并进来
    const lexTerms = lexiconExpansions(query, { fromRecent: analysis.fromRecent, recentTexts: ctx });
    const allTerms = mergeExpansionTerms(extTerms, lexTerms, maxTerms);
    if (allTerms.length) analysis = applyExpansions(analysis, allTerms, extSource || (extTerms.length ? 'external' : 'lexicon'));
    if (budget <= 0) return { ...baseEmpty, analysis };
    messages = recallMessages(chat, { query, analysis, excludeSeqs, now, force: analysis.force, forgotten: tomb });
    episodes = recallEpisodes(chat, { analysis, excludeIds: excludeEpisodeIds, now, force: analysis.force, forgotten: tomb });
  }
  if (budget <= 0) return { block: '', tokens: 0, episodes: [], messages: [], analysis, elapsedMs: 0 };
  if (!messages.length && !episodes.length) return { block: '', tokens: 0, episodes: [], messages: [], analysis, elapsedMs: Date.now() - started };

  const header = '【更早以前聊过的（按话题从旧记录里翻出来的，不一定全）】';
  const footer = '（对方提到旧事时自然接上；对不上就别硬提；别把这段当档案念，也别说“系统记录里写着”。）';
  const measure = (body) => estimateBudgetTokens(`${body}\n${footer}`);
  const items = [];
  for (const ep of episodes) {
    items.push(`- ${ep.date ? ep.date + ' ' : ''}《${ep.title}》：${ep.summary}`);
  }
  for (const m of messages) items.push(m.text);
  let body = header;
  const pickedEpisodes = [];
  const pickedMessages = [];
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
  if (!pickedEpisodes.length && !pickedMessages.length) return { block: '', tokens: 0, episodes: [], messages: [], analysis, elapsedMs: Date.now() - started };
  const block = `${body}\n${footer}`;
  return {
    block,
    tokens: estimateBudgetTokens(block),
    episodes: pickedEpisodes,
    messages: pickedMessages,
    analysis: {
      force: analysis.force, main: analysis.main, skip: false, strong: analysis.strong,
      expansion: analysis.expansion, expansionSource: analysis.expansionSource,
      expansionStrong: analysis.expansionStrong, fromRecent: analysis.fromRecent,
      temporal: analysis.temporal || 'any', followup: Boolean(analysis.followup), rangeOnly: Boolean(analysis.rangeOnly),
      timeRange: analysis.timeRange || null, multiTopic: analysis.multiTopic || [],
    },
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
  timeRangeOf,
  splitQueryParts,
  applyExpansions,
  lexiconExpansions,
  expandQuery,
  parseExpansionTerms,
  _clearExpansionCache,
  recallMessages,
  recallEpisodes,
  episodeCandidates,
  buildRecallBlock,
  bm25OnTokens,
  fmtDate,
  pickTombstoneTerms,
  pickPredicates,
  stripPredicateTerms,
  tombstoneTerms,
  forgottenEntries,
  isForgotten,
  stripForgotten,
};
