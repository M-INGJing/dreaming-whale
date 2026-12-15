'use strict';

/**
 * 机器人核心：判断要不要接话 → 组装提示词 → 由 DeepSeek 生成 → 写入记忆。
 * 这里不关心消息从哪来（微信 / 抖音等），只处理统一后的消息对象。
 *
 * 统一消息对象：
 * {
 *   platform: 'web'|'wechat'|'douyin',
 *   chatId:   '123456',              // 群 id 或用户 id
 *   chatType: 'private'|'group',
 *   senderId: 'wxid_xxx',
 *   senderName: '阿螈',
 *   text: '在吗',
 *   atMe: false,                     // 是否 @ 了鲸鲸 / 回复了鲸鲸
 *   msgId: '可选，用于去重',
 *   chatTitle: '深海鱼塘',            // 可选，群名
 * }
 */
const path = require('node:path');

/**
 * 长聊模式判定：对方明确想多聊，或最近连着发了好几条。
 * 命中后放宽字数上限与气泡数（默认 300 字 / 4 条），但仍然是聊天语气。
 */
const LONG_CHAT_RE = /(陪我聊|陪我说话|聊会儿|聊一会|多聊|长聊|别走|继续说|接着聊|我们聊聊|跟我聊聊|想聊聊|说说话)/;
/**
 * 把她自己说过的事（吃了/在/去了…）记进 life 当天事件，换会话也记得。
 * 返回实际入档的条数，方便测试。
 */
function recordSelfFacts(config, text, chatType, now = new Date(), logger = null, promptText = '') {
  try {
    if (chatType !== 'private') return 0;
    if ((config && config.life && config.life.chatWriteBack) === false) return 0;
    const facts = selfFacts.extract(text, { prompt: promptText });
    // 同一顿饭以第一次说法为准：今天已经记过「吃了X」，后面的「炒饭吧」不再改口
    let mealRecorded = false;
    try {
      mealRecorded = life.eventsToday(config).some((e) => /^吃了/.test(String((e && e.text) || e)));
    } catch { mealRecorded = false; }
    let n = 0;
    for (const fact of facts.slice(0, 2)) {
      if (/^吃了/.test(fact) && mealRecorded) continue;
      if (life.recordEvent(config, fact, now, 'chat')) {
        n += 1;
        logger && logger.info && logger.info('[life] 自述入档：' + fact);
      }
    }
    if (logger && logger.info && facts.length && !n) logger.info('[life] 自述重复，未入档：' + facts.join(' / '));
    return n;
  } catch (err) {
    if (logger && logger.warn) logger.warn('[life] 自述入档失败：' + ((err && err.message) || err));
    return 0;
  }
}

/**
 * 新闻/人事/政策的动态约束（放 tail，不进静态 system）：
 * 12-07 她答「张国清兼市委书记 / 上海换人了」——把热点标题里的人名和职务拼在一起。
 */
function newsHintFor(msg) {
  if (!msg) return '';
  if (msg.webText) {
    return '（新闻/人事/政策：人名、职务、地点必须和资料逐字对得上，资料里没同时出现的人名+职务绝对不许拼；转述热点时带上出处，拿不准就说「看到个标题」。）';
  }
  if (msg.webSearchStatus === 'empty' || msg.webSearchStatus === 'failed') {
    return '（这次没搜到资料：不要报具体人名/职务/政策，也不要编热点。）';
  }
  return '';
}

function detectLongChat(config, text, history, nowMs = Date.now()) {
  const lc = (config && config.chat && config.chat.longChat) || {};
  if (lc.enabled === false) return false;
  if (lc.explicitTrigger !== false && LONG_CHAT_RE.test(String(text || ''))) return true;
  const minutes = Math.max(1, Number(lc.minutes) || 10);
  const need = Math.max(1, Number(lc.minUserMsgs) || 3);
  const since = Number(nowMs) - minutes * 60000;
  const rows = Array.isArray(history) ? history : [];
  const count = rows.filter((m) => m && m.role === 'user' && Number(m.ts || 0) >= since).length;
  return count >= need;
}
const persona = require('../persona');
const life = require('../services/life');
const knownFacts = require('../services/knownFacts');
const story = require('../services/story');
const searchTriggers = require('../core/search/triggers');
const searchStats = require('../services/searchStats');
const searchFacts = require('../services/searchFacts');
const selfFacts = require('../services/selfFacts');
const features = require('../infra/features');
const { matchMaster, isVerifiedOwner } = require('../core/master');
const links = require('../adapters/links');
const searchService = require('../services/search');
const lunar = require('../core/lunar');
const lottery = require('../core/lottery');
const summarize = require('../core/summarize');
const todoService = require('../services/todoService');
const XhsService = require('../services/xhs').XhsService;
const biliWatch = require('../services/biliWatch');
const biliChat = require('../services/bili/chat');
const capabilities = require('../services/capabilities');
const { LlmError } = require('../llm/client');
const { describeError } = require('../infra/errors');
const { saveSettings } = require('../infra/config');
const personaStore = require('../persona/store');
const { sanitizeForModel, nameMatches, clampInt } = require('../core/text');
const trigger = require('../core/trigger');
const { INSULT_RE, INSULT_LOOSE_RE, namedHerIn } = require('../core/trigger');
const context = require('../core/context');
const { isEcho, reasksTopic } = require('../core/echo');
const { extractMentionNames } = require('../core/mentions');
const { COMMAND_HELP, extractCommand } = require('../core/commands');
const { cannedReply, dismissReply } = require('./stages/canned');
const reminderCore = require('../core/reminder');
const stickers = require('../adapters/stickers');
const voiceReply = require('../core/voiceReply');
const envInfo = require('../services/envInfo');
const { LIMITS } = require('../memory/constants');
const tokenCalibration = require('../memory/calibration');
const selfCard = require('../memory/selfCard');
const budgetPricing = require('../services/budget');

/**
 * 把正文里的 [[sticker:分类]] 标记抠干净，返回 { text, category }。
 *
 * 不用正则：模型有时把标记写在开头还没闭合，`[[sticker[\s\S]*$` 这类贪心写法
 * 会把整条回复吃光（用户那边就是「她突然不说话」）。这里逐个字符扫描：
 *   1. 小写副本里找 '[['，位置与原串一一对应（ASCII 大小写同长度）；
 *   2. 跳过空白后必须是 'sticker'（兼容 "[[ sticker : 炸毛"），再跳到分隔符；
 *   3. 有 ':' / '：' 才算给了分类，分类名去空白后 1~40 字且不含换行；
 *   4. 有 ']]' 删到 ']]'；没闭合就删到这一行末尾（不吞后面的段落）；
 *      没有分隔符只删标记本身。
 * 最多处理 3 个，全部删掉但只取第一个分类名。
 */
function stripStickerMarks(input) {
  let text = String(input == null ? '' : input);
  let category = '';
  let count = 0;
  let from = 0;
  while (count < 3) {
    const lower = text.toLowerCase();
    const open = lower.indexOf('[[', from);
    if (open < 0) break;
    let i = open + 2;
    while (i < lower.length && (lower[i] === ' ' || lower[i] === '\t')) i++;
    if (lower.slice(i, i + 7) !== 'sticker') { from = open + 2; continue; }
    let j = i + 7;
    while (j < lower.length && (lower[j] === ' ' || lower[j] === '\t')) j++;
    const hasDelimiter = lower[j] === ':' || lower[j] === '：';
    const start = hasDelimiter ? j + 1 : j;
    const close = text.indexOf(']]', start);
    let stop;
    if (close >= 0) {
      stop = close + 2;
      if (hasDelimiter && !category) category = text.slice(start, close);
    } else if (hasDelimiter) {
      // 没闭合：删到行尾，后面的段落不动；分类名最多取到行尾
      const lineEnd = text.indexOf('\n', start);
      stop = lineEnd < 0 ? text.length : lineEnd;
      if (!category) category = text.slice(start, stop);
    } else {
      stop = close === start ? close + 2 : start;
    }
    if (stop <= open) stop = Math.min(text.length, open + 9);
    text = text.slice(0, open) + text.slice(stop);
    count++;
    from = open;
  }
  category = String(category).split('\r').join('').split('\n').join('').trim();
  if (category.length < 1 || category.length > 40) category = '';
  return { text: text.trim(), category };
}

/**
 * 服务商报「上下文超长」时，不能把整段历史原样再发一次，也不该退化成只留当前一句。
 * 这里只认明确的上下文错误，别把普通 400 内容审核也当成超长。
 */
function isContextLengthError(err) {
  const text = [
    err && err.message,
    err && err.detail,
    err && err.userMessage,
    err && err.code,
  ].filter(Boolean).join(' ');
  return /context[_\s-]?length|maximum\s+context|context\s+(?:window|size).*(?:exceed|too\s+long)|too\s+many\s+tokens|(?:request|prompt|input|message|context)\s+(?:is\s+)?too\s+long|exceed(?:s|ed)?\s+(?:the\s+)?(?:maximum\s+)?context/i.test(text);
}

// 全局硬上限：所有会话加起来每分钟最多这么多条回复。
// 单会话上限（group.maxRepliesPerMinute，5–30）防的是「一个群里爆刷」，
// 这个是防「同时开了几十个群，每个都没超但加起来停不下来」。固定 30，不给配。
const GLOBAL_REPLY_CAP_PER_MINUTE = 30;
const memoryBudget = require('../memory/budget');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 程序版本：环境块里要报给模型（问「你是什么版本」时不能瞎说）。
// app.js 构造 Bot 时会显式传进来；测试里直接 new Bot 时用这个默认值。
const VERSION = require('../../package.json').version;

class Bot {
  constructor({ config, store, llm, logger, trace = null, now = () => new Date(), rng = Math.random, mockChunkDelayMs = 12, linkReader = null, calibration = null, version = VERSION }) {
    this.config = config;
    this.store = store;
    this.llm = llm;
    this.logger = logger;
    // 程序版本：环境块里要报给模型（问「你是什么版本」时不能瞎说）
    this.version = version;
    // 判定链落盘（src/core/trace.js）。测试/接口里可以不传，没有 trace 只是少一份证据。
    this.trace = trace;
    this.now = now;
    this.rng = rng;
    this.mockChunkDelayMs = mockChunkDelayMs;
    this.linkReader = linkReader || ((url) => links.describeLink(url, { timeoutMs: (config.links && config.links.timeoutMs) || 6000 }));
    this.calibration = calibration || null;
    this.startedAt = Date.now();
    // handle() 的按会话串行队列：key → 上一条的收尾 promise（M21）
    this._handleChains = new Map();
    // 全局回复时间戳（跨会话共用），只留在内存里：重启后重新数
    this.globalReplyTimes = [];
    this.lastBudget = null;
    this.lastUsage = null;
  }

  /** 按 provider|model 分别学习估算倍数；默认落在 data/calibration.json。 */
  calibrationEngine() {
    if (!this.calibration) {
      const dataDir = (this.config && this.config.paths && this.config.paths.dataDir)
        || path.join(process.cwd(), 'data');
      this.calibration = tokenCalibration.createCalibration({
        file: path.join(dataDir, 'calibration.json'),
      });
    }
    return this.calibration;
  }

  modelContext() {
    return {
      provider: String((this.llm && this.llm.provider) || (this.config && this.config.provider) || ''),
      model: String((this.llm && this.llm.model) || ''),
    };
  }

  sessionKey(msg) {
    const type = msg.chatType === 'group' ? 'g' : 'u';
    return `${msg.platform}:${type}:${msg.chatId}`;
  }

  /**
   * 设提醒：「十点半提醒我开会」→ 落库，并回一句确认。
   * 不在提醒范围内的普通消息原样返回 null，交给后面的正常流程。
   */
  async tryReminder({ msg, clean, key, now, isGroup, atMe }) {
    const service = this.reminders;
    if (!service) return null;
    const text = String((clean && clean.text) || '').trim();
    if (!text || text.length > 120) return null;

    // 取消 / 查看：只处理「取消提醒」「提醒列表」这种整句
    if (/^(?:取消|删除|清空)(?:所有|全部)?提醒[。.!！~～]*$/.test(text)) {
      if (isGroup && !isVerifiedOwner(this.config, msg)) {
        return { action: 'reply', key, msg, atMe, canned: '群里的提醒统一由已绑定 ID 的主人取消，避免误删其他人的提醒。', reason: 'not_owner' };
      }
      const pending = service.pendingFor(msg.chatId);
      if (!pending.length) return { action: 'reply', key, msg, atMe, canned: '这个会话没有待发的提醒。', reason: 'reminder_cancel' };
      let cancelled = 0;
      for (const item of pending) if (service.cancel(item.id).ok) cancelled += 1;
      const sending = pending.length - cancelled;
      return { action: 'reply', key, msg, atMe, canned: `取消了 ${cancelled} 条提醒。${sending ? `另有 ${sending} 条正在发送，无法保证撤回，请等待发送结果。` : ''}`, reason: 'reminder_cancel' };
    }
    if (/^(?:提醒列表|我的提醒|有哪些提醒)[。.!！~～?？]*$/.test(text)) {
      const pending = service.pendingFor(msg.chatId);
      if (!pending.length) return { action: 'reply', key, msg, atMe, canned: '这会儿没有待发的提醒。', reason: 'reminder_list' };
      const lines = pending.slice(0, 5).map((it) => `${reminderCore.describeWhen(new Date(it.dueAt), now)} ${it.text}`);
      return { action: 'reply', key, msg, atMe, canned: '还有这些：' + lines.join('；'), reason: 'reminder_list' };
    }

    if (!reminderCore.looksLikeReminder(text)) return null;
    let parsed = reminderCore.parseReminder(text, now);
    if (!parsed) parsed = await this.reminderFromModel(text, now);
    if (!parsed) return null;

    try {
      const item = service.add({
        wxid: msg.chatId,
        name: msg.chatTitle || msg.senderName || msg.chatId,
        chatType: msg.chatType,
        text: parsed.what,
        at: parsed.at,
        atName: msg.senderName || '',
      });
      this.logger && this.logger.info(`提醒已登记：${item.text} @ ${reminderCore.describeWhen(new Date(item.dueAt), now)}`);
      return {
        action: 'reply',
        key,
        msg,
        atMe,
        canned: reminderCore.confirmText(parsed, { now, group: isGroup, who: msg.senderName || '' }),
        reason: 'reminder_set',
      };
    } catch (err) {
      return { action: 'reply', key, msg, atMe, canned: '这个提醒没设上：' + ((err && err.message) || err), reason: 'reminder_error' };
    }
  }

  /**
   * 纪念日：「每年3月8日是我生日」「5月20号是我们认识的日子」。
   * 解析出月-日，登记成每年重复的提醒（到点提醒，发完顺延到明年）。
   */
  tryAnniversary({ clean, key, msg, atMe, now }) {
    const service = this.reminders;
    if (!service) return null;
    const text = String((clean && clean.text) || '').trim();
    if (!text || text.length > 120) return null;
    const parsed = reminderCore.parseAnniversary(text, now);
    if (!parsed) return null;
    const next = reminderCore.nextOccurrence(parsed.month, parsed.day, now);
    try {
      service.add({
        wxid: msg.chatId,
        name: msg.chatTitle || msg.senderName || msg.chatId,
        chatType: msg.chatType,
        text: parsed.what,
        at: next,
        atName: msg.senderName || '',
        recur: 'yearly',
        month: parsed.month,
        day: parsed.day,
      });
    } catch (err) {
      return { action: 'reply', key, msg, atMe, canned: '这个纪念日没设上：' + ((err && err.message) || err), reason: 'anniversary_error' };
    }
    const ymd = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
    return { action: 'reply', key, msg, atMe, canned: `好，以后每年 ${parsed.month} 月 ${parsed.day} 日提醒你「${parsed.what}」。最近一次是 ${ymd}。`, reason: 'anniversary_set' };
  }

  /**
   * 本地事实：农历 / 生肖 / 节气 / 过年中秋的日期与倒计时。
   * 纯计算，不联网、不调模型；不在此范围的原样返回 null。
   */
  tryLunar({ clean, key, msg, atMe, now }) {
    const text = String((clean && clean.text) || '').trim();
    if (!text || text.length > 60) return null;
    const d = now instanceof Date ? now : new Date(now);

    // 今天农历 / 阴历 / 初几
    if (/(今天|现在).{0,4}(农历|阴历|初几)|^(农历|阴历|初几)|(农历|阴历).{0,2}(几号|初几)/.test(text)) {
      const lu = lunar.solarToLunar(d.getFullYear(), d.getMonth() + 1, d.getDate());
      return { action: 'reply', key, msg, atMe, canned: `今天是农历${lu.text}（${lu.zodiac}年）。`, reason: 'lunar_today' };
    }
    // 今天节气
    if (/节气/.test(text)) {
      const term = lunar.solarTerm(d.getFullYear(), d.getMonth() + 1, d.getDate());
      return { action: 'reply', key, msg, atMe, canned: term ? `今天是${term}。` : '今天不是节气。', reason: 'lunar_term' };
    }
    // 过年 / 春节 / 中秋：日期 + 倒计时（只答明确在问的，不接「我过年回家」这种陈述）
    const askFestival = /还有几天|几天|哪天|什么时候|啥时候|几号|倒计时|放假/.test(text);
    if (askFestival) {
      let festival = null;
      if (/过年|春节|除夕|大年初一/.test(text)) festival = { name: '春节', next: lunar.nextSpringFestival(d) };
      else if (/中秋|八月十五/.test(text)) festival = { name: '中秋', next: lunar.nextMidAutumn(d) };
      if (festival && festival.next) {
        const today0 = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        const next0 = new Date(festival.next.getFullYear(), festival.next.getMonth(), festival.next.getDate());
        const days = Math.round((next0 - today0) / 86400000);
        const ymd = `${festival.next.getFullYear()}-${String(festival.next.getMonth() + 1).padStart(2, '0')}-${String(festival.next.getDate()).padStart(2, '0')}`;
        if (days === 0) return { action: 'reply', key, msg, atMe, canned: `今天就是${festival.name}呀！`, reason: 'lunar_festival' };
        return { action: 'reply', key, msg, atMe, canned: `${festival.name}是 ${ymd}，还有 ${days} 天。`, reason: 'lunar_festival' };
      }
    }
    return null;
  }

  /**
   * 娱乐抽签：骰子 / 抽签 / 塔罗。纯本地随机，秒回，不调模型。
   * 只在被明确要求时回；不在范围返回 null。
   */
  tryLottery({ clean, key, msg, atMe }) {
    const text = String((clean && clean.text) || '').trim();
    if (!text || text.length > 40) return null;
    if (/^(骰子|掷骰|掷个骰子|摇骰子|抽签|求签|抽个签|塔罗|占卜|算一卦)[。.!！~～\s]*$/.test(text)
      || /^(给我)?(掷|摇|扔)个?(骰子)$/.test(text)) {
      if (/骰/.test(text)) {
        return { action: 'reply', key, msg, atMe, canned: `🎲 掷出了 ${lottery.rollDice()} 点。`, reason: 'lottery_dice' };
      }
      if (/塔罗|占卜/.test(text)) {
        const t = lottery.drawTarot();
        const pos = t.isReversed ? '逆位' : '正位';
        return { action: 'reply', key, msg, atMe, canned: `🃏 ${t.name}（${pos}）：${t.isReversed ? t.reversed : t.upright}。`, reason: 'lottery_tarot' };
      }
      const lot = lottery.drawLots();
      return { action: 'reply', key, msg, atMe, canned: `🎋 ${lot.level}签：${lot.text}${lot.note ? '（' + lot.note + '）' : ''}`, reason: 'lottery_lots' };
    }
    return null;
  }

  /**
   * 待办清单：无固定时间的备忘。「记一下 X / 待办列表 / 完成待办 N / 删待办 N」。
   * 纯本地存储，秒回；不在范围返回 null。
   */
  tryTodo({ clean, key, msg, atMe }) {
    const text = String((clean && clean.text) || '').trim();
    if (!text || text.length > 120) return null;
    const chatId = msg.chatId;

    if (/^(?:待办列表|我的待办|待办清单|有哪些待办)[。.!！~～\s]*$/.test(text)) {
      const pending = todoService.pending(this.config, chatId);
      if (!pending.length) return { action: 'reply', key, msg, atMe, canned: '这会儿没有待办。跟我说「记一下 X」就能加一条。', reason: 'todo_list' };
      const lines = pending.slice(0, 8).map((it, i) => `${i + 1}. ${it.text}`);
      return { action: 'reply', key, msg, atMe, canned: '你的待办：\n' + lines.join('\n'), reason: 'todo_list' };
    }

    const addM = text.match(/^(?:记一下|记个待办|待办记|帮我记一下)\s+(.+)$/);
    if (addM) {
      const res = todoService.add(this.config, { chatId, chatType: msg.chatType, text: addM[1] });
      if (!res.ok) return { action: 'reply', key, msg, atMe, canned: '这条没记上，说清楚点试试？', reason: 'todo_add' };
      return { action: 'reply', key, msg, atMe, canned: `记下了：${res.item.text}。`, reason: 'todo_add' };
    }

    const doneM = text.match(/^(?:完成待办|待办完成)\s*(\d+)$/)
      || text.match(/第\s*(\d+)\s*条\s*(?:待办\s*)?(?:完成|做完了|搞定)[。.!！~～\s]*$/);
    if (doneM) {
      const res = todoService.complete(this.config, chatId, Number(doneM[1]));
      if (!res.ok) return { action: 'reply', key, msg, atMe, canned: '没找到这条待办，先看看「待办列表」吧。', reason: 'todo_done' };
      return { action: 'reply', key, msg, atMe, canned: `好，这条完成啦：${res.text} ✓`, reason: 'todo_done' };
    }

    const delM = text.match(/^(?:删待办|删除待办|删掉待办)\s*(\d+)$/);
    if (delM) {
      const res = todoService.remove(this.config, chatId, Number(delM[1]));
      if (!res.ok) return { action: 'reply', key, msg, atMe, canned: '没找到这条待办。', reason: 'todo_del' };
      return { action: 'reply', key, msg, atMe, canned: `好，划掉了：${res.text}`, reason: 'todo_del' };
    }
    return null;
  }

  /**
   * 上小红书：搜攻略 / 读笔记 / 发笔记。命令式触发，不依赖模型自觉。
   * 「搜小红书 XX」「看第 N 条」「发小红书…」以及草稿的「发 / 不发」确认都走这里；
   * 不在范围内的普通消息返回 null，交回正常流程。
   */
  async tryXhs({ clean, key, msg, atMe }) {
    const text = String((clean && clean.text) || '').trim();
    if (!text || text.length > 300) return null;
    if (!this.xhsService) this.xhsService = new XhsService(this.config, { logger: this.logger, llm: this.llm });
    const reply = await this.xhsService.handle(text, { chatId: msg.chatId || key });
    if (!reply) return null;
    return { action: 'reply', key, msg, atMe, canned: reply, reason: 'xhs' };
  }

  /** 规则解析不出来时，让模型把时间和事情抽成 JSON（模型不可用就放弃，不瞎猜） */
  async reminderFromModel(text, now) {
    if (!this.llm || this.llm.isMock || typeof this.llm.complete !== 'function') return null;
    const pad2 = (n) => String(n).padStart(2, '0');
    const nowText = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const raw = await this.llm.complete({
        system: [
          '你是一个提醒解析器。把用户这句话里的「提醒时间」和「提醒内容」抽出来。',
          `现在是 ${nowText}（本地时间）。只说今天/明天/后天/几点，按这个基准换成绝对时间。`,
          '只输出 JSON，不要解释、不要代码块围栏：{"at":"YYYY-MM-DD HH:mm","what":"要提醒的事"}',
          '如果这句话不是在让人提醒某件事，输出 {"at":"","what":""}。',
        ].join('\n'),
        turns: [{ role: 'user', content: String(text).slice(0, 120) }],
        maxTokens: 120,
        signal: controller.signal,
      });
      const jsonText = (String(raw || '').match(/\{[\s\S]*\}/) || [''])[0];
      if (!jsonText) return null;
      const obj = JSON.parse(jsonText);
      const at = new Date(String(obj.at || '').replace(' ', 'T'));
      const what = String(obj.what || '').trim().slice(0, 200);
      if (!what || !Number.isFinite(at.getTime())) return null;
      if (at.getTime() <= now.getTime()) return null;
      return { at, what, when: obj.at };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 最近别人说过的原话（含当前这条），用来判断她是不是在复读 */
  recentHeard(decision, limit = 6) {
    const msg = (decision && decision.msg) || {};
    const list = [];
    const current = String(msg.cleanText || msg.text || '').trim();
    if (current) list.push(current);
    try {
      const key = decision && decision.key;
      if (key) {
        const recent = this.store.messages(key, 20)
          .filter((m) => m.role === 'user' && m.text)
          .map((m) => String(m.text).trim())
          .filter((t) => t && t !== current);
        list.push(...recent.slice(-limit));
      }
    } catch { /* ignore */ }
    return list;
  }

  /** 她最近说过的几句，用来避免自己复读自己 */
  recentOwn(decision, limit = 4) {
    try {
      const key = decision && decision.key;
      if (!key) return [];
      return this.store.messages(key, 20)
        .filter((m) => m.role === 'assistant' && m.text && !m.error)
        .map((m) => String(m.text).trim())
        .slice(-limit);
    } catch {
      return [];
    }
  }

  normalize(msg) {
    const at = msg.atMe === true || msg.atMe === 1 || msg.atMe === '1' || msg.atMe === 'true';
    return {
      platform: String(msg.platform || 'web').slice(0, 20),
      chatId: String(msg.chatId ?? 'default').slice(0, 120),
      chatType: msg.chatType === 'group' ? 'group' : 'private',
      senderId: String(msg.senderId ?? 'anonymous').slice(0, 100),
      senderName: String(msg.senderName ?? '群友').slice(0, 60),
      text: String(msg.text ?? '').slice(0, 2000),
      atMe: at,
      msgId: msg.msgId ? String(msg.msgId).slice(0, 120) : '',
      chatTitle: msg.chatTitle ? String(msg.chatTitle).slice(0, 60) : '',
      replyToBot: msg.replyToBot === true,
      replyToName: String(msg.replyToName || msg.reply_to_name || '').slice(0, 60),
      replyToUserId: String(msg.replyToUserId || msg.reply_to_user_id || '').slice(0, 100),
      mentionedNames: (Array.isArray(msg.mentionedNames) ? msg.mentionedNames : Array.isArray(msg.mention_names) ? msg.mention_names : [])
        .map((x) => String(x && typeof x === 'object' ? (x.name || x.nickname || '') : x).trim()).filter(Boolean).slice(0, 4),
    };
  }

  buildTurns(msg, history, memoryBlock, tailBlock) {
    return context.buildTurns({ ...msg, botName: this.config.persona.name }, history, memoryBlock, tailBlock);
  }

  /**
   * 记忆拉取失败时的兜底上下文：整块放弃记忆（人物卡 / 事件 / 摘要 / 关系），
   * 只带这个会话最近的原文继续回复。
   *
   * 记忆读不出来是「少了一点了解」，不是「不能说话」；宁可回得普通一点，
   * 也不能让整条消息静默丢掉。原文也读不出来时返回空 recent，至少还能回当前这条。
   */
  recentOnlyContext(key, { isGroup = false } = {}) {
    const chat = (this.config && this.config.chat) || {};
    const configured = Number(isGroup ? chat.groupHistoryTurns : chat.historyTurns) || 20;
    const cap = Math.max(4, Math.min(200, configured));
    let recent = [];
    try {
      recent = (this.store.messages(key, cap) || []).filter((m) => m && m.text && !m.error);
    } catch { /* 连原文都读不出来就只回当前这条 */ }
    // 记忆块没了，历史再灌满也没意义，还容易把单轮预算顶爆：只留最近 6,000 字
    const kept = [];
    let chars = 0;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const len = String(recent[i].text || '').length;
      if (kept.length && chars + len > 6000) break;
      kept.unshift(recent[i]);
      chars += len;
    }
    return {
      chatId: key,
      card: null,
      events: [],
      block: '',
      relationsBlock: '',
      relations: [],
      mentions: [],
      summary: '',
      recent: kept,
      recentTokens: 0,
      summaryTokens: 0,
      memoryTokens: 0,
      relationsTokens: 0,
      notes: [],
      memoryFailed: true,
    };
  }

  /**
   * 判断并准备好这次回复（不调用模型）。返回 decision。
   */
  /** 联网搜索总开关：enabled=false 时连官方托管工具也不声明，避免“关了还在搜”。 */
  _webSearchEnabled() {
    const ws = (this.config && this.config.websearch) || {};
    return ws.enabled !== false && ws.native !== false;
  }

  /** 搜索统计 / 事实沉淀的落盘目录。 */
  _dataDir() {
    return (this.config && this.config.paths && this.config.paths.dataDir) || '';
  }

  /** 聊天里让她写/改/继续写故事：先干活，再把结果交给回复生成。 */
  async handleStoryRequest(rawMsg) {
    try {
      if (!(this.config.story && this.config.story.enabled !== false)) return '';
      if (!rawMsg || rawMsg.chatType === 'group') return '';
      const text = String(rawMsg.text || '').trim();
      const intent = story.detectChatIntent(text);
      if (!intent) return '';
      const runtime = { config: this.config, llm: this.llm, logger: this.logger };
      if (intent.kind === 'revise') {
        const out = await story.revise(runtime, text);
        if (!out.ok) return '';
        return `已按你的要求改了第${out.episode.no}集剧情：${out.changeNote}（新大纲 ${out.outlineCount} 幕）`;
      }
      if (intent.kind === 'write') {
        const out = await story.writeNewOrNext(runtime, intent.targetNo || 0);
        if (!out.ok) return '';
        if (out.continued) return `第${out.episode.no}集还没做完，我先接着写了：${out.wrote || out.label}`;
        return `新一集开写了：《${out.episode.title}》（${out.outlineCount || 0} 幕大纲）`;
      }
      if (intent.kind === 'continue') {
        const out = await story.writeNext(runtime, intent.stage || null);
        if (!out.ok) return '';
        return `第${out.episode.no}集已推进到${out.label}${out.wrote ? '，新写了：' + out.wrote : ''}`;
      }
      return '';
    } catch (err) {
      this.logger?.warn?.('[story] 剧情操作失败：' + describeError(err));
      return '';
    }
  }

  async decide(rawMsg, opts = {}) {
    const decision = await this._decide(rawMsg, opts);
    // 判定链：为什么回 / 为什么不回。只记原因、长度和状态，正文交给 trace 的短期原文副本
    // （默认不进导出包）。追踪本身出错也绝不能影响回消息。
    try {
      if (this.trace) {
        this.trace.record({
          msg: decision.msg || this.normalize(rawMsg),
          decision,
          state: this._lastTraceState || null,
          personaVersion: (this.config && this.config.persona && this.config.persona.personaVersion) || '',
          system: decision.system || '',
        });
      }
    } catch { /* 追踪失败不影响回消息 */ }
    return decision;
  }

  async _decide(rawMsg, opts = {}) {
    const msg = this.normalize(rawMsg);
    // normalize() 只保留固定字段，桥接状态（gateway 挂在消息上的 {online,uia,ffmpeg}）会丢；
    // 这里补回来，供本轮状态里那句「桥接在线 / 离线」用。
    if (rawMsg && rawMsg.bridgeStatus && typeof rawMsg.bridgeStatus === 'object') {
      msg.bridgeStatus = rawMsg.bridgeStatus;
    }
    // 管理员动态改窗口后，存储限额也要跟上；不会恢复之前已被丢弃的记录。
    if (this.store.limits) this.store.limits.maxMessages = Math.min(800, Math.max(this.store.limits.maxMessages, Number(this.config.chat.historyTurns || 200) + 2, Number(this.config.chat.groupHistoryTurns || 150) + 2));
    const key = this.sessionKey(msg);
    const now = this.now();
    const nowMs = now.getTime();
    // 群消息常带 "wxid_xxx:\n正文" 前缀，先去掉再识别 @/名字，否则别名不在行首会漏判。
    // 以前这里用 \s*（零空白也吞）："https://example.com" 被剥成 "//example.com"、
    // "Note: xxx" 也被截断，残缺文本进了提示词/搜索/记忆。wxid 前缀后面本来就有换行/空格，
    // 改成 \s+ 就够了（H8）。
    const rawText = String(msg.text || '').replace(/^[A-Za-z0-9_\-]{4,}:\s+/, '');
    const clean = persona.cleanIncomingForPersona(rawText, this.config);
    msg.cleanText = clean.text;
    // 聊天提到剧情/她在写的剧时，注入详细剧情；刚做完写/改操作也走这里
    const storyNote = String((opts && opts.storyNote) || '');
    const storyMention = /(剧|第\s*\d+\s*集|大纲|剧情|故事|分镜|脚本|角色|结局|下一集|下集|阿鲸|人设|桥段)/.test(String(clean.text || ''));
    let storyDetail = '';
    if (storyNote || storyMention) {
      try { storyDetail = story.chatBlock(this.config, { full: true }); } catch { storyDetail = ''; }
    }
    let atMe = msg.atMe || clean.atMe;
    const isGroup = msg.chatType === 'group';
    // 群里：@ 名单 + 文本里出现的别名；私聊：只认桥接明确给的提及名单（不做别名猜测）。
    // 关系块两种会话都用同一套逻辑（当前说话人 → 提到的第三人）。
    const mentionedNames = isGroup
      ? [...new Set([...(msg.mentionedNames || []), ...extractMentionNames(rawText, persona.aliasList(this.config))])].slice(0, 4)
      : [...new Set(msg.mentionedNames || [])].slice(0, 4);
    msg.mentionedNames = mentionedNames;
    const voiceRequested = msg.platform === 'wechat' && voiceReply.enabled(this.config, isGroup) && voiceReply.requested(clean.text);
    if (voiceRequested && !mentionedNames.length) atMe = true;
    msg.externalMentionNames = mentionedNames;
    msg.addressedToBot = Boolean(atMe || msg.replyToBot);

    // 系统号 / 通知类消息（比如「微信团队」的自动推送）一律不接话
    const sysNames = new Set([
      '微信团队', '微信支付', '服务通知', '订阅号消息', '文件传输助手',
      '微信运动', '微信公众平台', '腾讯客服', '微信安全中心',
      ...((this.config.wechat && this.config.wechat.ignoreSenders) || []).map((x) => String(x)),
    ]);
    if (/<a\s+href=|weixin:\/\//i.test(rawText) || sysNames.has(String(msg.senderName || ''))) {
      return { action: 'ignore', reason: 'system_notice', key, msg, atMe };
    }

    const session = this.store.ensureSession(key, {
      platform: msg.platform,
      chatId: msg.chatId,
      chatType: msg.chatType,
      title: msg.chatTitle,
    });
    // 给 decide() 外面的 trace 用：会话状态（静默期/接话窗口/限流计数）在这里才是最新的
    this._lastTraceState = session.state;

    // 1) 去重
    if (msg.msgId && this.store.isDuplicate(key, msg.msgId)) {
      return { action: 'ignore', reason: 'duplicate', key, msg };
    }
    if (msg.msgId) this.store.markSeen(key, msg.msgId);

    // 每个说话人分别跟踪最近的显式 @ 对象；只作为短时路由提示，不当作确定事实。
    if (isGroup) {
      const targets = session.state.externalTargets || (session.state.externalTargets = {});
      for (const [uid, value] of Object.entries(targets)) {
        if (nowMs - Number(value.ts || 0) > 60000) delete targets[uid];
      }
      if (atMe || msg.replyToBot) {
        delete targets[msg.senderId];
      } else if (mentionedNames.length) {
        targets[msg.senderId] = { names: mentionedNames, ts: nowMs };
        msg.directedElsewhere = true;
      } else if (targets[msg.senderId] && /你|您/.test(clean.text)) {
        msg.directedElsewhere = true;
        msg.inferredTargetNames = targets[msg.senderId].names;
      }
    }

    // 2) 记录收到的话（被忽略的也记，让它知道群里在聊什么）
    // 只 @ 不说话时：看看这个人刚才是不是问过什么，直接接着回答上一个问题。
    // 回填的是旧问题：标成 msg.recycled（M27），只拿它组装回复 —— 以前它会被当成新消息
    // 再落一次库、再抽一遍事实、再登记一遍提醒、再执行一遍命令（副作用全部重放）。
    if (isGroup && atMe && (!clean.text || /^[?？!！.。…~～\s]+$/.test(clean.text))) {
      try {
        const recent = this.store
          .messages(key, 8)
          .filter((m) => m.role === 'user' && m.text && String(m.text).trim().length > 1)
          .filter((m) => String(m.text).trim() !== String(rawText).trim())
          .filter((m) => {
            if (msg.senderId && m.uid) return String(m.uid) === String(msg.senderId);
            return !msg.senderName || String(m.name || '') === String(msg.senderName);
          });
        const last = recent[recent.length - 1];
        if (last && this.now().getTime() - Number(last.ts || 0) < 180000) {
          clean.text = String(last.text).trim();
          msg.cleanText = clean.text;
          msg.recycled = true; // 回填的旧问题：只用于组装回复，不重放副作用
        }
      } catch { /* ignore */ }
    }

    const hasText = Boolean(clean.text);
    let appended = null;
    if (hasText && !msg.recycled) {
      // 落库失败不能拖死这一轮：记忆/原文是加分项，回复本身要继续。
      // 以前这里没兜底，磁盘满 / 文件被占用时整条消息直接变成「不回话」。
      try {
        appended = this.store.appendMessage(key, {
          role: 'user',
          name: msg.senderName,
          uid: msg.senderId,
          text: clean.text,
          ts: nowMs,
          msgId: msg.msgId,
          addressedToBot: msg.addressedToBot,
          mentionedNames,
          inferredTargetNames: msg.inferredTargetNames || [],
          replyToName: msg.replyToName,
          replyToUserId: msg.replyToUserId,
        });
      } catch (err) {
        if (this.logger) this.logger.error('写入用户消息失败（继续回复）：' + describeError(err));
      }
    }
    // 人物卡也是记忆：读不出来就用空卡顶上（昵称退回微信昵称），别让整条消息陪葬。
    // 以前这里没兜底，记忆目录一坏（文件损坏 / 权限 / 迁移中）就直接抛到 _handleOnce。
    let profile = null;
    try {
      profile = this.store.profile(key, msg.senderId, msg.senderName);
    } catch (err) {
      if (this.logger) this.logger.error('读取人物卡失败（按空卡继续回复）：' + describeError(err));
      profile = { uid: msg.senderId, name: msg.senderName, nickname: '', notes: [], count: 0 };
    }
    // 群里用微信昵称区分说话人，避免用户改 profile.nickname 造成冒名；私聊仍沿用自报昵称。
    const displayName = isGroup
      ? (msg.senderName || profile.nickname || '')
      : (profile.nickname || msg.senderName || '');
    // 自述 / 纠正 / 手动记住的抽取在 Store.appendMessage 里同步完成：
    // 只写「当前 chat + 当前说话人」的卡，跨 chat 写入会直接抛错。
    // 回填的旧问题（recycled）在上面的 appendMessage 处整体跳过，不会重复抽事实。
    const state = session.state;
    const muted = state.mutedUntil > nowMs;

    // 识别「唯一的主人」（配置里 master.names / master.wxids）
    // 规则只写在 src/master.js，调试台预览提示词用的是同一个函数，不会出现
    //「控制台说认了、微信里却当陌生人」这种两边打架的情况。
    const masterCfg = (this.config.persona && this.config.persona.master) || {};
    const masterHit = matchMaster(this.config, msg);
    const isMaster = masterHit.isMaster;
    // 每条微信私聊都留一行判定，出问题直接看日志，不用猜
    if (msg.platform === 'wechat' && msg.chatType === 'private' && this.logger) {
      this.logger.info(
        `[master] 私聊 ${msg.senderName || '(无名)'}（${msg.senderId || '没有 id'}）→ ` +
        `${isMaster ? '主人' : '非主人'}${masterHit.reason ? '（' + masterHit.reason + '）' : ''}`
      );
    }
    // 昵称对上了、senderId 却没对上：八成是 master.wxids 里填了微信号或昵称，微信里认不出来。
    // 每个 id 只提醒一次，别刷日志。
    if (!isMaster && msg.platform === 'wechat' && masterHit.nameHit) {
      const sid = String(msg.senderId || '(没有 id)');
      this._masterWarned = this._masterWarned || new Set();
      if (!this._masterWarned.has(sid) && this.logger) {
        this._masterWarned.add(sid);
        this.logger.warn(
          `[master] 昵称「${msg.senderName}」在主人名单里，但 senderId「${sid}」和 persona.master.wxids 里的` +
          `「${masterHit.wxids.join('、') || '空'}」都对不上；微信里只认 senderId。` +
          `如果这是主人，把 ${sid} 填进 config.json 的 persona.master.wxids`
        );
      }
    }
    // 后面生成的文本要判断「是不是在对主人说话」（例如不许带脏字回骂）
    msg.isMaster = isMaster;

    // 提醒：任何会话、任何人都能设（「十点半提醒我开会」）。
    // 放在最前面：群里没 @ 她也要能设，且不能被后面的静默/忽略逻辑挡掉。
    // 回填的旧问题（recycled）不再登记一遍，否则只 @ 一下就多出一条重复提醒（M27）。
    if (hasText && !msg.recycled) {
      const reminderReply = await this.tryReminder({ msg, clean, key, now, nowMs, isGroup, atMe });
      if (reminderReply) return reminderReply;
      const anniversaryReply = this.tryAnniversary({ clean, key, msg, atMe, now });
      if (anniversaryReply) return anniversaryReply;
      const lunarReply = this.tryLunar({ clean, key, msg, atMe, now });
      if (lunarReply) return lunarReply;
      const lotteryReply = this.tryLottery({ clean, key, msg, atMe });
      if (lotteryReply) return lotteryReply;
      const todoReply = this.tryTodo({ clean, key, msg, atMe });
      if (todoReply) return todoReply;
      const xhsReply = await this.tryXhs({ clean, key, msg, atMe });
      if (xhsReply) return xhsReply;
    }

    // 对别人的话仍然旁听存档，但不触发命令、回怼或接话。
    if (isGroup && msg.directedElsewhere) {
      return { action: 'ignore', key, msg, reason: 'addressed_to_other' };
    }


    // 固定话术 · 退场分支：「让她滚 / 走吧 / 闭嘴」这类要先应一声再进静默，
    // 必须排在静音/禁言闸门之前（被赶走也得有交代）；实现见 pipeline/stages/canned.js。
    const dismiss = dismissReply(this, {
      msg,
      text: clean.text,
      isGroup,
      isMaster,
      atMe,
      state,
      nowMs,
      key,
    });
    if (dismiss) return dismiss;

    // 魔咒 / 管理员权限（只有主人能用）
    const adminReply = this.handleAdmin({ msg, clean, key, state, isMaster, nowMs });
    if (adminReply) return adminReply;

    // 主人在微信里禁言过这个群 → 一句话都不说
    const mutedGroups = (this.config.group && Array.isArray(this.config.group.mutedGroups)) ? this.config.group.mutedGroups : [];
    if (isGroup && mutedGroups.length) {
      const groupName = msg.chatTitle || session.title || '';
      if (mutedGroups.some((g) => g === '*' || nameMatches(groupName, g))) {
        return { action: 'ignore', reason: 'muted_group', key, msg };
      }
    }

    // 3) 命令（群里说「安静」这类自然语言命令，要先叫到鲸鲸才算；主人说话直接算）
    // 回填的旧问题（recycled）不再重复执行命令，那句话只用来组装回复（M27）
    let command = hasText && !msg.recycled ? extractCommand(clean.text) : null;
    const slashCommand = Boolean(command && /^[/／!！]/.test(command.raw));
    const addressed = atMe || msg.replyToBot;
    if (command && isGroup && !addressed && !slashCommand && !isMaster) command = null;
    if (command && isGroup && muted && command.type !== 'unmute') command = null;
    if (command) {
      return this.runCommand({ command, msg, key, profile, state, now, nowMs, atMe });
    }

    // 4) 群聊里没被叫到就先不说话
    // （triggerResult 以前叫 trigger，把模块导入 trigger 遮蔽了（L12），改个名）
    const triggerResult = this.computeTrigger({ msg, atMe, clean, isGroup, state, nowMs, isMaster });
    // 群里被人骂了但没 @：只有「骂的是她」才唤醒她反击。
    // 以前这里只看「文本带脏字」+「她刚说过话/在接话窗口」就唤醒 —— 于是群里任何人
    // 抱怨一句「这天气真垃圾」「股票跌了滚蛋吧」，她都会跳出来，还绕过静默期。
    if (!triggerResult.wake && isGroup && !atMe) {
      const said = String(clean.text || '');
      const insulted = INSULT_RE.test(said) || INSULT_LOOSE_RE.test(said);
      const guard = features.isOn(this.config, 'groupAddressGuard');
      // 只说「机器人」不再等于叫她：得带指代（这个/你/破/臭/傻/烂…），
      // 否则群里讨论「这破机器人又卡了」都会被当成骂她。
      const bareRobot = /(鲸鲸|小鲸|肥鱼)/i.test(said);
      const pointedRobot = guard
        ? /(这个|那个|你|破|臭|傻|烂|死)?\s*机器人/.test(said) && /(这个|那个|你|破|臭|傻|烂|死)/.test(said)
        : /机器人|人机|bot/i.test(said);
      const namedHer = guard ? bareRobot || pointedRobot : /(鲸鲸|小鲸|肥鱼|机器人|人机|bot)/i.test(said);
      const talkingToHer =
        Boolean(msg.replyToBot) ||
        (String(state.engagedBy || '') === String(msg.senderId || '') && Number(state.engagedUntil) > nowMs);
      // L1：这条明明在跟别人说话（@了别人 / 出现其他成员名字 / 第三人称指代）→ 不算骂她
      let talkingToOthers = false;
      if (guard) {
        const others = Array.isArray(msg.mentionedNames) ? msg.mentionedNames.filter(Boolean) : [];
        const otherMentioned = others.length > 0;
        const thirdPerson = /(他|她|楼上|楼下|那谁|某人|刚才那个)/.test(said) && !/(你|你们)/.test(said);
        const otherNames = (msg.otherMemberNames || []).some((n) => n && n !== msg.senderName && said.includes(n));
        talkingToOthers = otherMentioned || thirdPerson || otherNames;
      }
      const aimedAtHer = (namedHer || talkingToHer) && !talkingToOthers;
      const silent = Number(state.silentUntil) > nowMs;
      // 静默期内（被赶走了）不反击：除非 @ 她（上面 addressed 已解除静默）
      if (insulted && aimedAtHer && !silent) {
        triggerResult.wake = true;
        triggerResult.reason = 'insulted';
      }
      if (guard && talkingToOthers && this.logger) {
        this.logger.info(`[group] 判定在跟别人说话，不接：${said.slice(0, 24)}`);
      }
    }
    if (!triggerResult.wake) {
      return { action: 'ignore', reason: triggerResult.reason, key, msg, atMe };
    }
    // 只有明确叫她、定向叫她或同一个人接着聊，才延长接话窗口。
    // 不能让旁人的闲聊把窗口续下去。
    if (isGroup && ['addressed', 'directed', 'engaged', 'insulted'].includes(triggerResult.reason)) {
      state.engagedUntil = nowMs + Math.max(1, Number(this.config.group.engagedMinutes) || 6) * 60000;
    }
    if (muted) {
      return { action: 'ignore', reason: 'muted', key, msg, atMe };
    }
    // 同一个会话一分钟内已经回了太多条 → 先停一下，别越聊越乱。
    // 阈值跟「每分钟最多回几条」共用（原来这里硬编码 10，跟配置里的每分钟上限打架）。
    // state.replyTimes 在会话状态被重建时会丢条目（CHANGELOG 实测 1/4 漏拦），
    // 所以照搬 trigger.js 的兜底：再数一遍存储里真正落盘的助手消息，取两边较大的（M20）。
    const minuteAgo = nowMs - 60000;
    const recentList = Array.isArray(state.replyTimes) ? state.replyTimes.filter((t) => Number(t) > minuteAgo) : [];
    let recentCount = recentList.length;
    try {
      const stored = this.store
        .messages(key, 200)
        .filter((m) => m.role === 'assistant' && Number(m.ts) > minuteAgo).length;
      if (stored > recentCount) recentCount = stored;
    } catch { /* 读不到就按内存里的算 */ }
    const minuteCap = Number(this.config.group.maxRepliesPerMinute);
    if (minuteCap > 0 && recentCount >= minuteCap) {
      return { action: 'ignore', reason: 'burst_limit', key, msg, atMe };
    }
    // 全局闸门：所有会话合计每分钟最多 30 条（单会话都没超也可能整体刷起来）
    const globalNow = this.now().getTime();
    this.globalReplyTimes = (this.globalReplyTimes || []).filter((t) => globalNow - Number(t) < 60000);
    if (this.globalReplyTimes.length >= GLOBAL_REPLY_CAP_PER_MINUTE) {
      return { action: 'ignore', reason: 'global_minute_cap', key, msg, atMe };
    }

    // 固定话术：查自己的号 / 同意被损 / 主人点名吐槽（canned.js）。
    // 以前这些排在所有闸门前面（M19）：mute、禁言群、静默期、burst_limit 全挡不住；
    // 现在挪到静音/禁言/限流之后 —— 被静音时一律不接，consent/self_wxid 等分支
    // 在 canned.js 里还补了「群聊没 @ 不接」的门。
    const canned = cannedReply(this, {
      msg,
      text: clean.text,
      isGroup,
      isMaster,
      atMe,
      state,
      nowMs,
      key,
    });
    if (canned) return canned;

    // 对方只发了一个「？」→ 也回一个「？」
    if (hasText && /^[?？]+$/.test(String(clean.text || '').trim())) {
      return { action: 'reply', key, msg, atMe, canned: '？', reason: 'question_mark' };
    }

    // 整条就是已知缩写时走固定短回法，保证 kskbl 只回 zdjd，不让模型多发挥。
    const fixedAbbrev = hasText && persona.abbrevReply ? persona.abbrevReply(clean.text) : '';
    if (fixedAbbrev) {
      return { action: 'reply', key, msg, atMe, canned: fixedAbbrev, reason: 'abbrev' };
    }

    // 5) 只 @ 了一下、没说话（或只发了一串省略号/感叹号）
    if (!hasText || /^[?？!！.。…~～\s]+$/.test(clean.text || '')) {
      const rawText = String(msg.text || '');
      // 被用「乐乐 / 小乐乐」这种外号点名 → 当挑衅
      if (/乐乐/.test(rawText)) {
        return {
          action: 'reply',
          key,
          msg,
          atMe,
          canned: isMaster ? `${this.config.persona.ownerName || '主人'}你叫谁乐乐呢，哼` : '乐乐你叫谁呢',
          reason: 'nickname_provoke',
        };
      }
      return {
        action: 'reply',
        key,
        msg,
        atMe,
        canned: isGroup ? '在，怎么啦' : (isMaster ? `在呢${this.config.persona.ownerName || '主人'}，怎么啦` : '在，怎么了'),
        reason: 'bare_mention',
      };
    }

    // 群里被叫到一次后，接下来继续聊就接着回；换话题/沉默超时就不接了
    const engagedMinutes = Math.max(1, Number(this.config.group.engagedMinutes) || 6);
    if (isGroup) {
      if (atMe || msg.replyToBot) {
        state.engagedUntil = nowMs + engagedMinutes * 60000;
        state.engagedBy = String(msg.senderId || '');
      } else if (/(换个话题|不说这个|不聊这个|算了不聊|聊点别的|跳过这个话题|别聊了|没你事|跟你没关系|不关你事|没问你|别接话|不用接)/.test(clean.text || '')) {
        state.engagedUntil = 0;
        state.engagedBy = '';
      }
    }

    // 群聊触发判定后再并行获取链接和搜索资料，避免无关消息消耗网络预算。
    const linkUrls = (this.config.links && this.config.links.enabled === false)
      ? [] : links.extractUrls(clean.text || '');
    // B 站养鱼（只读）：开关打开且链接是 B 站视频（含 b23.tv 短链）时，优先读「页面信息+字幕+热评」，
    // 读不到再退回普通链接阅读器。关掉开关 = 完全不碰这条分支。
    const biliUrl = features.isOn(this.config, 'bili')
      ? linkUrls.find((u) => biliWatch.isVideoUrl(u) || biliWatch.isShortLink(u)) || '' : '';
    const linkTask = biliUrl
      ? biliWatch.readVideo(this.config, biliUrl, { logger: this.logger })
        .then((text) => text || (linkUrls.length ? this.readLink(linkUrls[0], key) : ''))
      : (linkUrls.length ? this.readLink(linkUrls[0], key) : Promise.resolve(''));
    if (biliUrl) {
      try {
        this.store.appendEvent(key, { type: 'bili', detail: String(clean.text || '').slice(0, 60), status: 'read' });
      } catch (err) { this.logger?.warn('[bili] stage=record_failed ' + describeError(err)); }
    }
    const searchResult = await searchService.search({
      text: clean.text,
      history: () => this.recentHeard({ msg, key }).filter(line => line !== clean.text),
      llm: this.llm, config: this.config.websearch || {}, now: this.now(),
      scope: key, dataDir: this._dataDir(),
      trace: (stage, data) => this.logger?.info('[search] stage=' + stage + ' ' + JSON.stringify(data)),
    });
    if (searchResult.status !== 'skipped') {
      try {
        this.store.appendEvent(key, {
          type: 'web',
          detail: String(clean.text || '').slice(0, 60),
          status: searchResult.status,
        });
      } catch (err) { this.logger?.warn('[search] stage=record_failed ' + describeError(err)); }
    }
    const linkText = await linkTask;
    // 长正文按预算整句截断，标记已截断，避免几万字顶爆提示词、或让她假装读完
    const linkFitted = summarize.trimToBudget(linkText, { maxChars: 1200 });
    msg.linkText = linkFitted.truncated ? linkFitted.text + '\n（正文较长，已截断；只据以上片段回应，别假装读完了全文。）' : linkFitted.text;
    // 通用搜索由官方托管工具执行：模型/渠道不支持时如实降级，不假装查过
    let searchPlan = searchResult.plan || null;
    if (searchPlan && searchPlan.need && searchPlan.kind === 'web'
      && typeof this.llm.canNativeSearch === 'function' && !this.llm.canNativeSearch()) {
      searchPlan = { ...searchPlan, need: false, reason: 'native_unavailable', unavailable: true };
    }
    msg.webText = searchResult.text;
    msg.webSearchStatus = searchResult.status === 'skipped' ? '' : searchResult.status;
    msg.webSearchReason = searchResult.reason;
    msg.searchPlan = searchPlan;
    if (msg.webText) this.logger?.info('联网资料已注入提示词：' + msg.webText.length + ' 字');

    // 认真讨论（不是随口闲聊）→ 允许说长一点、有观点
    const discussPattern = /(讨论|探讨|你觉得|你怎么看|你认为|为什么|该不该|要不要|是不是应该|如何选择|怎么选|怎么看|有道理吗|值得吗|价值观|人生|意义|观点|看法|利弊|优缺点)/;
    const discussUntil = Number(state.discussUntil) || 0;
    const discussion = Boolean(discussUntil > nowMs || (clean.text && clean.text.length >= 8 && discussPattern.test(clean.text)));
    if (discussion) state.discussUntil = nowMs + 10 * 60000; // 聊到一个话题就连续 10 分钟算讨论
    msg.discussion = discussion;

    // 6) 组装提示词：只加载「当前 chat + 当前说话人」的卡，绝不跨聊天取。
    // 记忆块（人物卡 + 相关事件 + 摘要）放进最后一条 user 消息，进 system 会打断前缀缓存。
    // 关系块（A 提到 B）挂在记忆块后面，同一个尾部位置；开关跟着 features.relations 走。
    const relationsOn = features.isOn(this.config, 'relations');
    // 校准样本够（n ≥ 10）才让 scale 参与裁剪；trimScale 已量化到 0.05，窗口不会每轮抖。
    const modelInfo = this.modelContext();
    const trimScale = this.calibrationEngine().trimScale(modelInfo);
    // 记忆（人物卡 / 事件 / 摘要 / 关系）是加分项，不是回复的前提：
    // buildContext 抛错（记忆文件坏了 / 磁盘满 / 正在迁移）时整块放弃，
    // 只带本会话最近的原文继续回复 —— 以前这里没兜底，异常会一路抛到
    // _handleOnce，最后变成「这条不回话」。失败本身仍然要报 error。
    let mem;
    try {
      // 长期记忆：换说法/代词 → 先扩词（可选，只在“明确想旧事”时花一次模型调用；超时/失败自动退回词典）
      let recallExpansions = null;
      const memCfg = this.config && this.config.memory;
      if (memCfg && Number(memCfg.recallTokens) > 0 && memCfg.recallExpand === true) {
        try {
          const exp = await this.store.expandRecallQuery({ key, query: clean.text });
          if (exp && exp.terms && exp.terms.length) recallExpansions = exp;
        } catch (err) {
          this.logger?.debug?.('[memory] 回忆扩词失败：' + describeError(err));
        }
      }
      mem = this.store.buildContext({
        key,
        uid: msg.senderId,
        name: displayName,
        query: clean.text,
        now: nowMs,
        isGroup,
        mentionedNames,
        relationsEnabled: relationsOn,
        tokenScale: trimScale,
        recallExpansions,
      });
      this._memoryErrorLogged = false;
      if (mem && mem.recallInfo && (mem.recallInfo.episodes || mem.recallInfo.messages)) {
        this.logger?.info?.('[memory] 回忆命中：episode ' + mem.recallInfo.episodes + ' 条 / 旧消息 ' + mem.recallInfo.messages + ' 条 / '
          + mem.recallInfo.tokens + ' token / 明确想旧事=' + mem.recallInfo.force + ' / 扩词='
          + ((mem.recallInfo.expansion || []).slice(0, 6).join('、') || '无')
          + ((mem.recallInfo.multiTopic || []).length ? ' / 多话题=' + mem.recallInfo.multiTopic.length : '')
          + (mem.recallInfo.temporal && mem.recallInfo.temporal !== 'any' ? ' / 时间=' + mem.recallInfo.temporal : '')
          + (mem.recallInfo.timeRange && mem.recallInfo.timeRange.label ? ' / 时间窗=' + mem.recallInfo.timeRange.label : '')
          + (mem.recallInfo.followup ? ' / 追问' : '')
          + ' / ' + mem.recallInfo.elapsedMs + 'ms');
      }
    } catch (err) {
      if (this.logger) {
        // 第一次带完整堆栈（能定位到具体模块），之后同一进程内只留一行 code/detail，别每条消息刷一遍
        const info = describeError(err);
        const detail = this._memoryErrorLogged ? info : `${info}\n${(err && err.stack) || ''}`;
        this.logger.error('拉取记忆失败（本轮放弃记忆块，只用 recent 消息回复）：' + detail);
      }
      this._memoryErrorLogged = true;
      mem = this.recentOnlyContext(key, { isGroup });
    }
    const notes = mem.notes || [];
    if (notes.length && msg.senderId) {
      try {
        this.store.touchNotes(key, msg.senderId, notes, nowMs);
      } catch { /* 「提过几次」没记上不影响这轮回复 */ }
    }
    // mem.recent 已经按 3,200 token 预算裁过；刚写入的当前消息先去掉，由 buildTurns 统一拼一次
    const history = mem.recent || [];
    const currentSeq = appended && appended.seq;
    const historyForTurns = (currentSeq && history.length && history[history.length - 1].seq === currentSeq)
      ? history.slice(0, -1)
      : history;
    let knownBlock = '';
    try {
      const kf = (this.config.chat && this.config.chat.knownFacts) || {};
      knownBlock = knownFacts.collect(historyForTurns, {
        now: nowMs,
        hours: kf.hours,
        maxFacts: kf.maxFacts,
        maxAsked: kf.maxAsked,
        enabled: kf.enabled !== false,
      }).block;
    } catch (err) {
      this.logger?.warn?.('[facts] 已知事实抽取失败 ' + describeError(err));
    }
    // 聊到剧情时按长聊处理：允许 2~4 句把剧情讲清楚（不受 100 字限制）
    const longChat = detectLongChat(this.config, clean.text, historyForTurns, nowMs) || Boolean(storyDetail);
    if (longChat) this.logger?.info('[长聊] 本轮回 2~3 句：' + String(clean.text || '').slice(0, 20));
    const groupParticipants = isGroup
      ? [...new Set(history.filter((m) => m.role === 'user' && m.name).map((m) => String(m.name)))].slice(-16)
      : [];
    // 群聊风格：从最近消息估计群友的句子长度和常用梗，让她跟着学
    let groupStyleText = '';
    if (isGroup) {
      try {
        const terms = persona.slangTerms ? persona.slangTerms(this.config) : [];
        const others = history.filter((m) => m.role !== 'assistant' && m.text).slice(-30);
        const avg = others.length ? Math.round(others.reduce((n, m) => n + String(m.text).length, 0) / others.length) : 0;
        const joined = others.map((m) => String(m.text)).join(' ');
        const hits = terms
          .map((t) => [t, joined.split(t).length - 1])
          .filter((pair) => pair[1] > 0)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map((pair) => pair[0]);
        if (avg) groupStyleText = `这个群平均每句约 ${avg} 个字${hits.length ? '，最近常用：' + hits.join('、') : ''}。`;
      } catch { /* ignore */ }
    }
    // 被攻击 / 主人被骂 → 进入最大火力模式
    const insultRe = INSULT_RE;
    const dirtyRe = /操|草|妈|傻逼|婊|贱|死|滚|逼/;
    const heardText = String(clean.text || '');
    // 骂到她头上，或者骂到她主人头上，都算开战
    const masterNameList = (masterCfg.names || []).map((n) => String(n).toLowerCase()).filter(Boolean);
    const masterMentioned = /主人/.test(heardText) || masterNameList.some((n) => n && heardText.toLowerCase().includes(n));
    // 只有在「骂的是她」时才开火。以前这里是裸匹配：群里任何人抱怨一句
    // 「这天气真垃圾」「股票跌了滚蛋吧」，她都会以为在骂自己，然后跳出来对喷 ——
    // 表现就是「没人 @ 她，她还在说话」。
    // 注意「你」不能单独算数：群里说「张三你个傻逼」那个「你」指的是张三，不是她。
    // 只有在正跟她对话（@她 / 回复她 / 同一个人的接话窗口）时，「你」才指向她。
    const inConversationWithSender =
      Boolean(atMe || msg.replyToBot) ||
      (isGroup && String(state.engagedBy || '') === String(msg.senderId || '') && Number(state.engagedUntil) > nowMs);
    // 直接点名她/叫机器人，无论谁说的都算
    const namedHer = /(鲸鲸|小鲸|肥鱼|机器人|人机|bot)/i.test(heardText);
    // 正在跟她对话的人，哪怕只说「傻逼」两个字、不带「你」不带名字，也是在骂她；
    // 但「张三你个傻逼」里的「你」指的是张三，不在对话中就不算。
    const aimedAtHer = namedHer || inConversationWithSender;
    let fight = !isMaster && aimedAtHer && insultRe.test(heardText);
    let fightDirty = fight && dirtyRe.test(heardText);
    let fightOnMaster = Boolean(fight && masterMentioned);
    let fightTarget = null;
    // 主人说「有人骂我 / 帮我怼他」：翻最近的记录，把骂他的人揪出来当靶子
    if (isMaster && /(有人骂我|谁骂我|他骂我|她骂我|骂我了|刚才骂我|帮我骂|帮我怼|怼他|有人喷我)/.test(heardText)) {
      try {
        const recent = this.store.messages(key, 20).filter((m) => m.role === 'user' && m.uid && String(m.uid) !== String(msg.senderId));
        for (let i = recent.length - 1; i >= 0; i -= 1) {
          const line = String(recent[i].text || '');
          if (insultRe.test(line) || /臭|破|傻|烂|没用|闭嘴|烦人|装/.test(line)) {
            fightTarget = { name: recent[i].name || '那个人', text: line.slice(0, 60) };
            break;
          }
        }
      } catch { /* ignore */ }
      if (fightTarget) {
        fight = true;
        fightDirty = true;
        fightOnMaster = true;
      }
    }
    // buildTurns 也要知道在不在对喷：对喷时不洗掉脏话，否则模型看不见对面骂了啥
    msg.fight = fight;
    msg.fightReason = triggerResult.reason || '';
    msg.fightDirty = fightDirty;
    msg.fightTarget = fightTarget;
    msg.fightOnMaster = fightOnMaster;

    // 表情包节奏：明确索要优先；严肃窗口按说话人存，只决定“要不要催”，不禁止模型自己发。
    // 只有微信通道才有表情包能力；其它渠道（QQ 等）不参与，免得白算一次随机。
    msg.stickerDemand = msg.platform === 'wechat'
      ? this.stickerDemandFor({
        state,
        uid: msg.senderId,
        text: clean.text || '',
        nowMs,
      })
      : false;

    // 这一轮的环境 / 桥接状态：
    //   envBlock 是稳定信息（系统、时区、所在地），跟着静态块进 system，逐字节不变；
    //   bridgeLine 每轮都可能变（掉线/恢复），塞进「本轮状态」的尾部，不打碎前缀缓存。
    const envBlock = envInfo.systemBlock(this.config, this.version);
    const turnState = { envBlock, bridgeLine: envInfo.bridgeLine(msg) };

    // 动作账本也是记忆的一部分：读不出来就不带，别把整条回复拖死
    let recentEvents = [];
    try { recentEvents = this.store.events(key, 12) || []; } catch { recentEvents = []; }
    // 提示词拆成两块：system 只放静态人设/规则/日期，尾部放这一轮会变的东西
    // （心情、说话人、字数、@、梗、联网资料、动作账本……），前缀缓存才不会被每轮打断。
    // features.staticSystem=false 时完全回到旧行为：所有内容都在 system，tail 为空串。
    // 她自己的生活：当前在干嘛 + 今天的小事 + 本周剧（读文件，不调模型）
    let lifeBlock = '';
    try {
      lifeBlock = life.blockFor(this.config, new Date(nowMs));
    } catch (err) {
      this.logger?.warn?.('[life] 状态注入失败 ' + describeError(err));
    }
    const promptParts = persona.buildPromptParts({
      config: this.config,
      sessionKey: key,
      msg: { ...msg, lifeState: Boolean(lifeBlock), longChat, senderName: displayName, chatTitle: msg.chatTitle || session.title, isMaster, atMe, addressedToBot: Boolean(atMe || msg.replyToBot), mentionedNames, groupParticipants, linkText, discussion, groupStyleText, fight, fightDirty, fightOnMaster, voiceRequested, replyToName: msg.replyToName, ts: nowMs },
      profile,
      // 记忆不再进 system：人物卡/事件/摘要统一放最后一条 user 消息（mem.block）
      notes: [],
      noteReminders: [],
      sessionSummary: '',
      // 外部动作账本：她做过什么（发表情包、交给桥接、读链接、联网），
      // 不塞进去她就永远不知道自己的副作用，只能编。
      events: recentEvents,
      now,
      envBlock,
    });
    const system = promptParts.system;
    // 桥接状态接在本轮状态最后一行；旧行为路径（tail 为空）也照样带上
    let moodHint = '（时间只按本轮提示里的「现在」答，不自己换算，也不要说「十一点了」这种和实际不符的钟点。）';
    if (longChat) {
      moodHint += '（对方想多聊：回 2~3 句、40 字以上，接住对方的话并追问一个细节，别一句结束；不要写小作文。）';
    }
    if (lifeBlock.includes('卡在')) {
      moodHint += '（这周剧正卡着：对方问起就说一句卡在哪、有点烦，语气真实，但别丧，也别主动汇报。）';
    }
    let storyHint = '';
    if (storyNote) {
      storyHint = `（你刚完成了一次剧情操作：${storyNote}；回复时自然告诉对方结果，最好带上 1~2 个新剧情里的具体细节，别说做不到。）`;
    } else if (storyDetail && storyMention) {
      storyHint = '（对方提到了你在做的剧：如果是在问剧情，就用 2~4 句把这一集具体发生了什么讲清楚——谁、想干嘛、怎么翻车/反转、结尾如何——引用下面【详细剧情】里的大纲情节和台词，别只回标题；如果对方要改剧情而你还没改，就说明可以怎么改。）';
    }
    const tail = [
      promptParts.tail,
      lifeBlock,
      moodHint,
      storyDetail,
      storyHint,
      capabilities.block(this.config),
      capabilities.commandAbilities(this.config),
      capabilities.recentBlock(this.config, now),
      newsHintFor(msg),
      knownBlock,
      turnState.bridgeLine,
    ].filter(Boolean).join('\n');
    // 记忆块 = 人物卡/事件/摘要 + 关系卡 + 她自己记下的长期偏好（SelfCard）+ B 站块（都可为空）
    let biliBlock = '';
    try {
      biliBlock = biliChat.blocks(this.config, clean.text, new Date(nowMs));
    } catch (err) {
      this.logger?.warn('[bili] 注入失败 ' + describeError(err));
    }
    const selfBlock = selfCard.blockFor(this.config);
    let recentLife = '';
    try {
      recentLife = life.recentBlock(this.config);
    } catch { recentLife = ''; }
    const memoryBlock = [mem.block, mem.recallBlock, mem.relationsBlock, selfBlock, recentLife, biliBlock].filter(Boolean).join('\n\n');
    const turns = this.buildTurns({ ...msg, ts: nowMs }, historyForTurns, memoryBlock, tail);

    // 预算：system 只测量，不裁剪；dialogueBudget 默认 5,500，给裁剪窗口用。
    // 硬上限看**真实输入估算**（system + 实际 turns），不再拿 system + 预算上限冒充。
    let promptBudget;
    const buildBudgetFor = (turnsToUse, withRelations) => memoryBudget.buildBudget(system, {
      dialogueBudget: this.config && this.config.memory && this.config.memory.dialogueBudget,
      // 关系卡开着就从 recent 里切出 120 token，预算口径和 Store 的分片保持一致
      relations: withRelations,
      // 长期记忆回忆（旧原文 + 旧 episode）也从 recent 里切一块；与 Store 的 plan 用同一份配置
      recallTokens: this.config && this.config.memory && this.config.memory.recallTokens,
      turns: turnsToUse,
    });
    try {
      promptBudget = memoryBudget.assertWithinHardLimit(buildBudgetFor(turns, relationsOn));
    } catch (err) {
      // 超硬上限以前直接 ignore（只有一行 error 日志，用户看到的是「她突然不回话」）。
      // 现在先丢掉记忆块 + 关系块（用 recentOnlyContext）重算一次，仍超才拒绝。
      let retried = null;
      if (!mem.memoryFailed) {
        try {
          const plain = this.recentOnlyContext(key, { isGroup });
          const recent = plain.recent || [];
          const curSeq = appended && appended.seq;
          const plainHistory = (curSeq && recent.length && recent[recent.length - 1].seq === curSeq)
            ? recent.slice(0, -1)
            : recent;
          const plainTurns = this.buildTurns({ ...msg, ts: nowMs }, plainHistory, '', tail);
          retried = memoryBudget.assertWithinHardLimit(buildBudgetFor(plainTurns, false));
          // decision.turns 引用的就是这个数组：原地换成「没有记忆块」的版本
          turns.length = 0;
          turns.push(...plainTurns);
          mem = { ...plain, memoryTokens: 0 };
        } catch {
          retried = null;
        }
      }
      if (!retried) {
        this.logger && this.logger.error(
          `单轮输入超硬上限，拒绝调用模型：system≈${err.budget ? err.budget.systemTokens : '?'} token`
          + `（${describeError(err)}）`
        );
        return { action: 'ignore', reason: 'input_budget_exceeded', key, msg, atMe };
      }
      promptBudget = retried;
      this.logger && this.logger.warn('单轮输入超硬上限，已丢掉记忆块/关系块重算预算后继续');
    }
    // 只把计数挂到 decision / Bot 上，供日志和内部 status 用；不打印记忆正文
    const applied = this.calibrationEngine().apply(promptBudget.estimatedPromptTokens, modelInfo);
    promptBudget.calibrationScale = applied.scale;
    promptBudget.calibratedPromptTokens = applied.calibrated;
    promptBudget.calibrationN = applied.n;
    this.lastBudget = {
      ...promptBudget,
      memoryTokens: mem.memoryTokens || 0,
      summaryTokens: mem.summaryTokens || 0,
      recentTokens: mem.recentTokens || 0,
      relationsTokens: mem.relationsTokens || 0,
      recallTokens: mem.recallTokens || 0,
      tokenScale: trimScale,
    };
    promptBudget = this.lastBudget;
    if (this.logger) {
      this.logger.debug(
        `记忆预算：system=${promptBudget.systemTokens} dialogue=${promptBudget.dialogueBudget} `
        + `input=${promptBudget.estimatedPromptTokens} calibrated=${promptBudget.calibratedPromptTokens} `
        + `recent=${promptBudget.recentTokens}`
      );
    }

    // 对喷的台词交给模型自己现编；只有没配 Key 的演示模式才用本地库顶着
    if (fight && this.llm.isMock) {
      const kinds = persona.clapbackKinds({ dirty: true });
      const first = persona.clapbackPick(kinds, this.rng);
      if (first) {
        const combo = this.rng() < 0.6 ? persona.clapbackPick(['反问', '爹味'], this.rng) : '';
        const text = combo && combo !== first ? first + '，' + combo : first;
        return { action: 'reply', key, msg, atMe, canned: text, reason: 'clapback', system, tail, turns, longChat, turnState, budget: promptBudget };
      }
    }

    if (this.llm.isMock) {
      const text = persona.mockReply({
        text: clean.text,
        userName: displayName,
        chatType: msg.chatType,
        notes,
        rng: this.rng,
      });
      return { action: 'reply', key, msg, atMe, system, tail, turns, longChat, mock: true, text, reason: triggerResult.reason, turnState, budget: promptBudget };
    }
    return { action: 'reply', key, msg, atMe, system, tail, turns, longChat, mock: false, reason: triggerResult.reason, turnState, budget: promptBudget };
  }

  computeTrigger(args) {
    return trigger.computeTrigger(this, args);
  }

  /** 魔咒 + 管理员命令。返回 decision，或 null 表示继续走普通聊天流程 */
  handleAdmin({ msg, clean, key, state, isMaster, nowMs }) {
    // 不接受昵称兜底或上游传来的 isMaster 标记作为管理凭据。
    isMaster = isVerifiedOwner(this.config, msg);
    const adminCfg = this.config.admin || {};
    const spell = String(adminCfg.spell || '').trim();
    const minutes = Math.max(1, Math.min(1440, Number(adminCfg.minutes) || 30));
    const allowAll = adminCfg.allowAll === true;
    const text = String((clean && clean.text) || '').trim();
    const say = (msgText, commandType = 'admin') => ({
      action: 'command', commandType, key, msg, atMe: true, reason: 'admin', text: msgText,
    });

    // 1) 输入魔咒
    if (spell && text === spell) {
      if (!isMaster && !allowAll) {
        this.store.redactLastMessage(key, '（已隐藏：有人试图使用魔咒）');
        this.logger && this.logger.warn(`[admin] 非主人「${msg.senderName}」尝试使用魔咒，已忽略`);
        return { action: 'ignore', reason: 'not_owner', key, msg, atMe: Boolean(msg && msg.atMe) };
      }
      state.adminUntil = nowMs + minutes * 60000;
      // 时限权限认人不认会话：记下是谁拿到的，别的群友/聊友不能借光（见下面 2) 的门）
      state.adminUser = String(msg.senderId || '');
      this.store.redactLastMessage(key, '（已隐藏：管理员验证）');
      this.store.markDirty();
      this.logger && this.logger.info(`[admin] 主人 ${msg.senderName} 获得管理员权限 ${minutes} 分钟（会话 ${key}）`);
      const warn = msg.chatType === 'group' ? '（群里别人也能看到魔咒，下次建议私聊发）' : '';
      return say(
        `（魔咒生效）管理员权限 ${minutes} 分钟。可以发：状态 / 改模型 deepseek-v4-pro / 演示模式 开|关 / 群聊主动接话 开|关 / 重置记忆 / 清空所有记忆 / 退出管理${warn}`,
        'admin_spell'
      );
    }

    // 管理权限每次按当前配置复核；旧会话中的魔咒时限不是独立凭据。
    // 移除主人 ID 或关闭 allowAll 后应立即撤销旧权限，避免历史冒名授权继续生效。
    const adminOk = isMaster || allowAll;
    if (!adminOk) {
      const looksControl =
        /(禁言|解禁|静音)/.test(text) ||
        /^(?:别|不要|停止)(?:再)?(?:在)?\s*.+?群/.test(text) ||
        /^让\s*.+?群\s*(?:闭嘴|安静)/.test(text);
      if (looksControl) {
        return say('这个得先开管理员权限才能改：先发魔咒，再说「解除禁言 群名」。', 'admin_hint');
      }
      return null;
    }
    const remainingText = '不限时';

    // —— 群禁言（让某个群安静） ——
    let mg;
    // 允许「你/请/帮我」开头，允许「暂时/先」前缀
    const mt = String(text).replace(/^(?:你|请|麻烦|帮我|能不能|可不可以|可以|先|暂时)+/, '').trim();
    if (/^(?:禁言列表|群聊禁言|禁言名单|黑名单)$/.test(text)) {
      const list = (this.config.group && this.config.group.mutedGroups) || [];
      return say(list.length ? '当前禁言：' + list.map((x) => (x === '*' ? '所有群' : x)).join('、') : '现在没有禁言的群。');
    }
    if ((mg = mt.match(/^(?:别|不要|停止|暂时不要)(?:再)?(?:在)?\s*(.+?)\s*(?:那个)?群(?:里|中|里面)?\s*(?:说话|发言|说)(?:了|啦|啊|呀|吧|嘛)?[。.!！~～]*$/))
        || (mg = mt.match(/^(?:禁言|屏蔽)\s*(.+?)$/))
        || (mg = mt.match(/^把\s*(.+?)\s*(?:群)?\s*禁言$/))
        || (mg = mt.match(/^让\s*(.+?)\s*(?:群)?\s*闭嘴$/))) {
      const g = String(mg[1]).replace(/[「」"'“”]/g, '').replace(/(那个|这个)?群$/, '').trim();
      if (g) {
        const list = Array.isArray(this.config.group.mutedGroups) ? this.config.group.mutedGroups.slice() : [];
        if (!list.some((x) => nameMatches(x, g))) list.push(g);
        personaStore.save(this.config, { mutedGroups: list });
        this.logger && this.logger.info('[admin] 群禁言：' + g);
        return say(`好，以后不在「${g}」群里说话了。（想恢复就发：解除禁言 ${g}）`);
      }
    }
    if (/^(?:所有群禁言|全部群禁言|只在私聊说话)$/.test(text)) {
      personaStore.save(this.config, { mutedGroups: ['*'] });
      return say('好，所有群都不说话了，只陪你私聊。');
    }
    // 全解分支要排在单群解禁前面（M23）：以前它排在后面，「允许所有群」「解除禁言 所有群」
    // 会被下面单群那条 `(.+?)` 先吞掉（「所有群」被当成群名），全解分支永远走不到。
    if (/^(?:解除所有群禁言|解除所有禁言|取消所有禁言|全部恢复|允许所有群)$/.test(mt)
        || /^(?:解除禁言|取消禁言|解开禁言|解禁)[\s]*(?:(?:所有|全部)(?:个)?(?:群|群聊)?)?[。.!！~～]*$/.test(mt)) {
      personaStore.save(this.config, { mutedGroups: [] });
      return say('所有群的禁言都解开了。');
    }
    if ((mg = mt.match(/^(?:解除禁言|取消禁言|允许)\s*(.+?)(?:了|啦|啊|吧|嘛)?[。.!！~～]*$/))
        || (mg = mt.match(/^解禁\s*(.+?)$/))
        || (mg = mt.match(/^解开\s*(.+?)\s*(?:群)?\s*的?禁言$/))
        || (mg = mt.match(/^解除对\s*(.+?)\s*的?禁言$/))
        || (mg = mt.match(/^让\s*(.+?)\s*(?:群)?\s*(?:可以|能)\s*说话$/))
        || (mg = mt.match(/^(?:恢复|放开)\s*(?!默认|语态|人设)(.+?)\s*(?:群)?\s*(?:说话)?$/))) {
      const g = String(mg[1]).replace(/[「」"'“”]/g, '').trim();
      // '*'（所有群禁言）不归单群解禁管：放行一个群不能顺手把全禁言清掉
      const list = (Array.isArray(this.config.group.mutedGroups) ? this.config.group.mutedGroups : [])
        .filter((x) => x === '*' || !nameMatches(x, g));
      personaStore.save(this.config, { mutedGroups: list });
      return say(`好，「${g}」群恢复说话了。`);
    }

    // —— 上下文长度 / 人味开关 ——
    let mm2;
    if ((mm2 = text.match(/^(?:上下文|记忆长度|记忆条数)\s*(\d{1,3})$/))) {
      const n = Math.max(6, Math.min(120, Number(mm2[1])));
      const groupN = Math.min(n, 100);
      personaStore.save(this.config, { historyTurns: n, groupHistoryTurns: groupN });
      return say(`上下文长度改成 ${n} 条（群聊 ${groupN} 条）。`);
    }
    if ((mm2 = text.match(/^上下文\s*(短|中|长)$/))) {
      const map = { 短: 16, 中: 48, 长: 96 };
      const n = map[mm2[1]];
      const groupN = Math.min(n, 100);
      personaStore.save(this.config, { historyTurns: n, groupHistoryTurns: groupN });
      return say(`上下文调成「${mm2[1]}」：私聊 ${n} 条、群聊 ${groupN} 条。`);
    }
    if ((mm2 = text.match(/^(?:情绪|心情)\s*(开|打开|关|关闭)$/))) {
      const on = /开/.test(mm2[1]);
      personaStore.save(this.config, { emotions: on });
      return say(on ? '好，会带情绪说话。' : '好，语气收平，不太表露情绪。');
    }
    if ((mm2 = text.match(/^(?:主动|主动关心|主动找话题)\s*(开|打开|关|关闭)$/))) {
      const on = /开/.test(mm2[1]);
      personaStore.save(this.config, { proactive: on });
      return say(on ? '好，会主动关心你、接话题。' : '好，不主动找话题了，你问什么答什么。');
    }
    if ((mm2 = text.match(/^(?:观点|立场|主见)\s*(开|打开|关|关闭)$/))) {
      const on = /开/.test(mm2[1]);
      personaStore.save(this.config, { opinions: on });
      return say(on ? '好，会有自己的看法，也敢不同意你。' : '好，不输出立场，顺着你说。');
    }
    if ((mm2 = text.match(/^(?:互怼|骂主人|顶嘴|允许顶嘴)\s*(开|打开|关|关闭)$/))) {
      const on = /开/.test(mm2[1]);
      personaStore.save(this.config, { masterRoast: on });
      return say(on
        ? '行，那你骂我我就回嘴了，不带脏字那种。'
        : '好，那我挨骂就受着，不还口了。');
    }
    if ((mm2 = text.match(/^人味\s*(高|中|低)$/))) {
      const level = mm2[1];
      const patch = level === '高'
        ? { emotions: true, proactive: true, opinions: true }
        : level === '中'
          ? { emotions: true, proactive: false, opinions: true }
          : { emotions: false, proactive: false, opinions: false };
      personaStore.save(this.config, patch);
      return say(`人味调到「${level}」：${level === '高' ? '有情绪、会主动、有自己观点' : level === '中' ? '有情绪和观点，但不主动找话' : '平铺直叙，不主动、不表态'}`);
    }

    // —— 语态 / 长短 / 颜文字 / 能力（微信里直接调，持久保存） ——
    let mm;
    if ((mm = text.match(/^(?:语态|说话方式|风格|人设)\s*[:：]?\s*([\s\S]{1,120})$/))) {
      const v = mm[1].trim();
      personaStore.save(this.config, { text: v });
      personaStore.recordTune(this.config, { field: 'text', msg });
      this.logger && this.logger.info('[admin] 语态调整：' + v);
      return say(`好，说话方式记下了：${v}（一直生效，重启也保留）`);
    }
    if ((mm = text.match(/^(?:语气|口吻)\s*(温柔|活泼|可爱|高冷|毒舌|正经|抽象)$/))) {
      const map = {
        温柔: '温柔软一点，句子短，别端着',
        活泼: '活泼一点，多用语气词，可以开玩笑',
        可爱: '可爱一点，稍微卖萌但不腻',
        高冷: '高冷一点，话少、不主动卖萌、不撒娇',
        毒舌: '嘴可以毒一点，吐槽犀利但不人身攻击',
        正经: '正经一点，少用网络用语和颜文字',
        抽象: '短句、玩梗、装傻、游戏黑话，能五个字说完就别十个字',
      };
      personaStore.save(this.config, { preset: mm[1], text: map[mm[1]] });
      personaStore.recordTune(this.config, { field: 'preset', msg });
      this.logger && this.logger.info('[admin] 语气切到 ' + mm[1]);
      return say(`语气切成「${mm[1]}」了：${map[mm[1]]}`);
    }
    if ((mm = text.match(/^(?:长度|字数)\s*(私聊|群聊)\s*([0-9]{2,4})$/))) {
      const n = Math.max(20, Math.min(600, Number(mm[2])));
      const patch = mm[1] === '私聊' ? { privateMaxChars: n } : { groupMaxChars: n };
      personaStore.save(this.config, patch);
      return say(`${mm[1]}回复上限改成 ${n} 字了。`);
    }
    if (/^回复\s*(短一点|再短点|长一点|再长点)$/.test(text)) {
      const shorter = /短/.test(text);
      const d = this.config.chat;
      const pv = shorter ? Math.max(40, Math.round(d.privateMaxChars * 0.7)) : Math.min(400, Math.round(d.privateMaxChars * 1.3));
      const gv = shorter ? Math.max(20, Math.round(d.groupMaxChars * 0.7)) : Math.min(150, Math.round(d.groupMaxChars * 1.3));
      personaStore.save(this.config, { privateMaxChars: pv, groupMaxChars: gv });
      return say(`好，${shorter ? '短' : '长'}一点：私聊 ${pv} 字、群聊 ${gv} 字。`);
    }
    if ((mm = text.match(/^颜文字\s*(关|少|正常|多)$/))) {
      personaStore.save(this.config, { emoji: mm[1] });
      personaStore.recordTune(this.config, { field: 'emoji', msg });
      return say(`颜文字用量：${mm[1]}。`);
    }
    if ((mm = text.match(/^能力\s*(链接|链接阅读|主动接话|群聊主动接话)\s*(开|打开|关|关闭)$/))) {
      const on = /开/.test(mm[2]);
      if (/链接/.test(mm[1])) {
        personaStore.save(this.config, { links: on });
        return say(`链接阅读已${on ? '打开' : '关闭'}。`);
      }
      personaStore.save(this.config, { freeChat: on });
      return say(`群聊主动接话已${on ? '打开' : '关闭'}。`);
    }
    if (/^(恢复默认|重置语态|恢复人设|清空设定)$/.test(text)) {
      personaStore.clear(this.config);
      this.logger && this.logger.info('[admin] 人设与能力恢复默认');
      return say('人设和能力的自定义都清空了，恢复默认。');
    }

    if (/^(状态|管理状态|查看状态)$/.test(text)) {
      const s = this.store.summary();
      const mock = this.llm.isMock;
      const muted = this.config.group.mutedGroups || [];
      return say(
        `管理员在线（${remainingText}）｜模型：${mock ? '演示模式' : this.llm.providerLabel + ' · ' + this.llm.model}` +
        `｜记忆：${s.sessions} 个聊天 / ${s.messages} 条消息` +
        `｜上下文：${this.config.chat.historyTurns} 条` +
        `｜语态：${this.config.persona.stylePreset || '默认'}${this.config.persona.styleText ? '（' + this.config.persona.styleText.slice(0, 12) + '）' : ''}` +
        `｜人味：情绪${this.config.persona.emotions === false ? '关' : '开'}/主动${this.config.persona.proactive === false ? '关' : '开'}/观点${this.config.persona.opinions === false ? '关' : '开'}` +
        `｜长短：私聊${this.config.chat.privateMaxChars}/群聊${this.config.chat.groupMaxChars}字` +
        `｜禁言群：${muted.length ? muted.map((x) => (x === '*' ? '所有群' : x)).join('、') : '无'}` +
        `｜链接：${!this.config.links || this.config.links.enabled !== false ? '开' : '关'}`
      );
    }
    if (/^(管理)?帮助$/.test(text)) {
      return say('管理员命令：状态 / 上下文 20 / 人味 高|中|低 / 情绪 开|关 / 主动 开|关 / 观点 开|关 / 语态 <描述> / 语气 温柔|活泼|高冷|毒舌|正经 / 长度 私聊 120 / 回复 短一点 / 颜文字 少|多|关 / 能力 链接 开|关 / 能力 主动接话 开|关 / 改模型 <模型名> / 演示模式 开|关 / 重置记忆 / 清空所有记忆 / 恢复默认 / 退出管理');
    }
    if (/^演示模式\s*(开|打开|关|关闭|关掉)$/.test(text)) {
      const on = /开/.test(text);
      try { saveSettings(this.config, { mock: on }); } catch { /* 测试环境无路径 */ }
      this.llm.reload();
      this.logger && this.logger.info(`[admin] 演示模式 ${on ? '开' : '关'}`);
      return say(on ? '演示模式已打开：接下来用内置台词，不调用模型。' : `演示模式已关闭：用真模型 ${this.llm.model} 说话。`);
    }
    const m = text.match(/^(?:改模型|换模型|模型)\s+([A-Za-z0-9._\-\/:]{2,60})$/);
    if (m) {
      const model = m[1];
      // deepseek-* 自动切到 DeepSeek 官方接口，qwen-* 切回百炼，省得还要单独改服务商
      const lower = model.toLowerCase();
      let provider = '';
      let baseUrl = '';
      if (lower.startsWith('deepseek')) { provider = 'deepseek'; baseUrl = 'https://api.deepseek.com'; }
      else if (lower.startsWith('qwen') || lower.startsWith('qwq')) { provider = 'qwen'; baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'; }
      else if (lower.startsWith('glm')) { provider = 'zhipu'; baseUrl = 'https://open.bigmodel.cn/api/paas/v4'; }
      try {
        saveSettings(this.config, provider ? { provider, model, baseUrl, mock: false } : { model, mock: false });
      } catch { /* ignore */ }
      this.llm.reload();
      this.logger && this.logger.info(`[admin] 模型切到 ${model}${provider ? '（服务商 ' + provider + '）' : ''}`);
      return say(`模型已切到 ${model}（服务：${this.llm.providerLabel}）。`);
    }
    // 「接 deepseek / 用千问 / 切智谱」：切换服务商，Key 从各自存档里取
    const providerAlias = {
      ds: 'deepseek', deepseek: 'deepseek', 深度求索: 'deepseek',
      qwen: 'qwen', 千问: 'qwen', 通义: 'qwen', 通义千问: 'qwen',
      glm: 'zhipu', zhipu: 'zhipu', 智谱: 'zhipu',
      siliconflow: 'siliconflow', 硅基: 'siliconflow', 硅基流动: 'siliconflow',
      ollama: 'ollama', 本地: 'ollama',
    };
    // 前缀必须带「接/用/切到/换成/切换到」（M25）：以前整段可省，
    // 「本地」「千问」这种普通词命中就静默切走 LLM 并落盘
    const pm = text.match(/^(?:接|用|切到|换成|切换到)\s*([A-Za-z\u4e00-\u9fff]{1,12})(?:\s*(?:chat|v3|flash|plus))?$/i);
    if (pm) {
      const target = providerAlias[pm[1].toLowerCase()] || providerAlias[pm[1]];
      if (target) {
        const preset = { deepseek: ['https://api.deepseek.com', 'deepseek-flash'], qwen: ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.8-flash'], zhipu: ['https://open.bigmodel.cn/api/paas/v4', 'glm-4.7-flash'], siliconflow: ['https://api.siliconflow.cn/v1', 'deepseek-ai/DeepSeek-V4.1-Flash'], ollama: ['http://127.0.0.1:11434/v1', 'qwen3:8b'] }[target];
        try { saveSettings(this.config, { provider: target, baseUrl: preset[0], model: preset[1], mock: false }); } catch { /* ignore */ }
        this.llm.reload();
        this.logger && this.logger.info(`[admin] 切到服务商 ${target}`);
        const ok = !this.llm.isMock;
        return say(ok
          ? `好，切到 ${this.llm.providerLabel}，模型 ${this.llm.model}。`
          : `好，切到 ${this.llm.providerLabel} 了，但还没有这个服务的 Key：去设置页填，或把 Key 发我。`);
      }
    }
    if (/^(?:群聊)?主动接话\s*(开|打开|关|关闭|关掉)$/.test(text)) {
      const on = /开/.test(text);
      // 以前只改内存（this.config.group.freeChat = on），重启就丢；
      // 照「能力 主动接话」的写法补落盘（M24）
      personaStore.save(this.config, { freeChat: on });
      this.config.group.freeChat = on;
      this.logger && this.logger.info(`[admin] 群聊主动接话 ${on ? '开' : '关'}`);
      return say(on ? '群聊主动接话已打开（按概率接话，仍受冷却限制）。' : '群聊主动接话已关闭。');
    }
    if (/^重置记忆$/.test(text)) {
      if (!isMaster) return say('只有已绑定发送者 ID 的主人才能清空记忆。', 'permission_denied');
      this.store.resetSession(key);
      return say('这个聊天的记忆已清空。');
    }
    if (/^清空所有记忆$/.test(text)) {
      if (!isMaster) return say('只有已绑定发送者 ID 的主人才能清空记忆。', 'permission_denied');
      this.store.resetAll();
      return say('所有聊天的记忆已清空。');
    }
    if (/禁言|群.*(别说|不要|安静)|不要在.*群/.test(text)) {
      return say('这句我没听明白。改成「禁言 鼠标」或者「别在鼠标群说话」试试。');
    }
    if (/^(退出管理|结束管理|关闭管理|收起魔咒)$/.test(text)) {
      state.adminUntil = 0;
      state.adminUser = '';
      this.store.markDirty();
      this.logger && this.logger.info('[admin] 管理员权限已关闭');
      return say('管理员权限已关闭。');
    }
    return null;
  }

  runCommand({ command, msg, key, profile, state, nowMs, atMe }) {
    const g = this.config.group;
    const finish = (text, extra = {}) => ({ action: 'command', commandType: command.type, key, msg, atMe, text, reason: 'command', ...extra });
    const owner = isVerifiedOwner(this.config, msg);
    if ((command.type === 'reset' || (msg.chatType === 'group' && ['mute', 'unmute'].includes(command.type))) && !owner) {
      return finish('这个操作仅限已绑定发送者 ID 的主人。', { commandType: 'permission_denied', reason: 'not_owner' });
    }
    switch (command.type) {
      case 'help':
        return finish(COMMAND_HELP);
      case 'status': {
        if (!owner) return finish('人家在线，详细运行状态仅主人可查看。');
        const summary = this.store.summary();
        const mood = persona.moodFor(new Date(nowMs));
        const mode = this.llm.isMock ? '演示模式（未配置 API Key）' : `DeepSeek ${this.llm.model}`;
        return finish(
          `咕噜~ 人家现在心情${mood.name}，脑子用${mode}，记得 ${summary.sessions} 个聊天、${summary.notes} 条关于大家的小事。尾巴状态：良好。`
        );
      }
      case 'reset': {
        this.store.resetSession(key);
        return finish('呜…刚才的聊天人家忘掉啦（只清掉这个聊天框的记忆哦）🫧');
      }
      // 「记忆」命令已随记忆入口隐藏整体移除（远端 memory v2）；M29 的
      // 「群聊只回自己的笔记」防护不再适用该分支。
      case 'remember': {
        if (!command.arg) return finish('记住什么呀？说「记住：你爱吃辣」这样，人家才记得住 (｡•̀ᴗ-)✧');
        const kind = /答应|明天|后天|下周|要记着|别忘|提醒/.test(command.arg)
          ? 'promise'
          : (/不喜欢|讨厌|别|怕|雷/.test(command.arg) ? 'taboo' : 'fact');
        const notes = this.store.addNote(key, msg.senderId, command.arg, { kind, confidence: 1, explicit: true, pinned: true });
        return finish(`记住啦：${command.arg}。`);
      }
      case 'forget': {
        const { removed } = this.store.removeNote(key, msg.senderId, command.arg);
        return finish(removed ? `好，忘掉「${command.arg}」了。…刚刚是不是有人说话？` : '人家本来就没记这个呀，是不是记错鲸了？');
      }
      case 'name': {
        if (!command.arg) return finish('那你想让人家叫你什么？说「叫我小海」这样就行。');
        this.store.setNickname(key, msg.senderId, command.arg);
        return finish(`好呀，以后就叫你「${command.arg}」啦，写进小本本了 (｡•̀ᴗ-)✧`);
      }
      case 'mute': {
        const minutes = clampInt(command.arg || g.muteDefaultMinutes, 1, 1440, g.muteDefaultMinutes);
        this.store.setMuted(key, minutes * 60000);
        return finish(`好…人家闭嘴 ${minutes} 分钟，有急事就 @ 我，我会偷偷看一眼的（尾巴缩起来）`);
      }
      case 'unmute': {
        this.store.setMuted(key, 0);
        return finish('咕噜！人家回来了~ 想我了吗？');
      }
      default:
        return finish(COMMAND_HELP);
    }
  }

  /**
   * 上下文超长时砍掉一半历史，只重试一次。
   * 群聊的 buildTurns 把所有历史压进一条 user 消息，所以单条时按事件行砍一半；
   * 无论哪条路径都保留最后一条（当前消息），不会退化成「只留当前一句」。
   * @returns {boolean} 是否真的变短、可以重试
   */
  shrinkTurnsForContext(decision) {
    if (!decision) return false;
    const turns = Array.isArray(decision.turns) ? decision.turns : [];
    if (!turns.length) return false;
    let next = null;

    if (turns.length > 1) {
      const keep = Math.max(1, Math.ceil(turns.length / 2));
      next = turns.slice(-keep);
    } else {
      // 群聊：一条 user 里塞了历史事件 + 当前消息 + 记忆块，按历史行砍一半
      const only = turns[0] || {};
      const content = String(only.content || '');
      const splitAt = content.indexOf('【当前需要回应的消息】');
      const historyAt = content.indexOf('【按时间排序的历史】');
      if (splitAt > 0 && historyAt >= 0 && historyAt < splitAt) {
        const head = content.slice(0, historyAt + '【按时间排序的历史】'.length);
        const beforeCurrent = content.slice(historyAt + '【按时间排序的历史】'.length, splitAt);
        const afterCurrent = content.slice(splitAt);
        const lines = beforeCurrent.split('\n').filter((line) => line.trim());
        if (lines.length > 2) {
          const keep = Math.max(1, Math.ceil(lines.length / 2));
          next = [{
            ...only,
            content: head + '\n' + lines.slice(-keep).join('\n') + '\n' + afterCurrent,
          }];
        }
      }
    }

    if (!next || !next.length) return false;
    if (JSON.stringify(next) === JSON.stringify(turns)) return false;
    decision.turns = next;
    // 重试前的预算也要按新 turns 重算，否则 compareUsage 还会拿旧窗口估算
    decision.budget = memoryBudget.buildBudget(decision.system, {
      dialogueBudget: this.config && this.config.memory && this.config.memory.dialogueBudget,
      turns: next,
    });
    this.logger && this.logger.warn(`上下文超长，砍掉一半历史后重试（turns ${turns.length} → ${next.length}）`);
    return true;
  }

  /**
   * 流式生成回复文本片段（含演示模式）。
   */
  async *generate(decision, { signal } = {}) {
    if (decision.action === 'command') {
      yield decision.text;
      return;
    }
    if (decision.canned) {
      yield decision.canned;
      return;
    }
    if (decision.mock) {
      const text = decision.text || '';
      for (let i = 0; i < text.length; i += 2) {
        if (signal && signal.aborted) return;
        yield text.slice(i, i + 2);
        if (this.mockChunkDelayMs > 0) await sleep(this.mockChunkDelayMs);
      }
      return;
    }
    let retried = false;
    let sent = false;
    // 本轮从哪个 usage 水位开始：流式重试会再调一次模型，结束时按水位累加
    const usageMark = Number(this.llm && this.llm.usageSeq) || 0;
    // 流式请求可能还没吐字就报 context_length；此时可以安全地换半窗重试。
    // 已经吐过字就不能重试，否则用户会看到两段拼接的回复。
    while (true) {
      try {
        for await (const piece of this.llm.stream({ system: decision.system, turns: decision.turns, signal, webSearch: this._webSearchEnabled() })) {
          sent = true;
          yield piece;
        }
        break;
      } catch (err) {
        if (!sent && !retried && isContextLengthError(err) && this.shrinkTurnsForContext(decision)) {
          retried = true;
          continue;
        }
        throw err;
      }
    }
    this.recordUsage(decision, this.usageSince(usageMark));
  }

  /** 偶尔在句尾补一个 emoji 或颜文字（由「颜文字用量」档位决定概率） */
  pickEmoji(text) {
    // 吵架大赛模式不发表情：正在喷人突然来个 🍚 很出戏
    const chance = (persona.fightModeOn && persona.fightModeOn(this.config)) ? 0 : persona.emojiChanceFor(this.config);
    if (!chance) return text;
    if (/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text)) return text;
    if (this.rng() > chance) return text;
    // 一半颜文字、一半 emoji：以前只有 emoji，所以调「颜文字」也看不到颜文字
    if (this.rng() < 0.5) return text + ' ' + persona.kaomojiPick(this.rng);
    const list = ['🐋', '🥺', '😭', '✨', '💧', '🫧'];
    return text + ' ' + list[Math.floor(this.rng() * list.length)];
  }

  /** 写入鲸鲸自己的回复，返回气泡数组 */
  /**
   * 这条回复要不要补一张表情包（实验性）。
   * 总闸关着直接返回 null，调用方不用判断。
   *
   * 分类优先用模型写的 [[sticker:分类]]；模型没写、但用户明确要表情包时，
   * 按原话里的分类名兜底（认不出就用有图的默认分类），避免“嘴上说发了、其实没发”。
   * @returns {{emotion: string, path: string}|null}
   */
  stickerFor(decision, text) {
    if (!stickers.isOn(this.config) || !this.stickerService) return null;
    if (decision && decision.error) {
      this.logger?.info('[sticker] stage=decision result=skip reason=reply_error');
      return null;
    }
    const msg = (decision && decision.msg) || {};
    if (msg.platform !== 'wechat' || !msg.chatId) return null;
    let category = decision && decision.stickerCategory;
    // 模型可能写中文名（开心/撒娇），统一成内部 key 再判断有没有图
    if (category) {
      const normalized = stickers.categoryFromName(this.config, category);
      if (normalized) category = normalized;
    }
    // 模型写了空分类/写错名字：换成家族里第一个有图的
    if (category && !stickers.isUsableCategory(this.config, category)) {
      category = stickers.resolveUsableCategory(this.config, category);
    }
    // 用户明确要，或这一轮命中提醒且开了“必发”：模型没写标记也补一张。
    // 必发只在命中提醒的轮次生效；严肃/求助轮次 demand 本来就是 false。
    if (!category) {
      const userText = String(msg.cleanText || msg.text || '');
      const rawEnsure = this.config.sticker && this.config.sticker.ensureSend;
      const ensure = rawEnsure === true || rawEnsure === 1 || /^(1|true|on|yes)$/i.test(String(rawEnsure || ''));
      const demanded = Boolean(decision && decision.stickerDemand);
      if (stickers.isStickerRequest(userText) || (ensure && demanded)) {
        category = stickers.categoryInText(this.config, userText)
          || (ensure && demanded ? stickers.moodCategory(this.config, userText + '\n' + String(text || '')) : '')
          || stickers.defaultCategory(this.config);
      }
    }
    if (!category) {
      this.logger?.info('[sticker] stage=decision result=skip reason=no_category_or_demand');
      return null;
    }
    if (decision) decision.stickerCategory = category;
    try {
      return this.stickerService.plan(msg, category);
    } catch (err) {
      if (this.logger) this.logger.warn('[sticker] stage=plan result=failed ' + describeError(err));
      return null;
    }
  }

  /**
   * 严肃场景的短窗口：按说话人记 15 分钟 / 连续 4 条普通消息，先到先解除。
   * 只影响“要不要催她带图”，不禁止模型自己写标记。
   * @returns {boolean} 这条消息是否仍处于严肃窗口
   */
  updateSeriousState(state, uid, text, nowMs) {
    const map = state.seriousByUser || (state.seriousByUser = {});
    const key = String(uid || '');
    for (const k of Object.keys(map)) {
      const entry = map[k];
      if (!entry || Number(entry.until || 0) < nowMs - 60 * 60 * 1000) delete map[k];
    }
    const entry = map[key];
    if (stickers.isSeriousText(text)) {
      map[key] = { until: nowMs + stickers.SERIOUS_WINDOW_MS, turns: 0 };
      return true;
    }
    if (!entry || nowMs >= Number(entry.until || 0)) {
      if (entry) delete map[key];
      return false;
    }
    if (stickers.isLivelyText(text)) {
      delete map[key];
      return false;
    }
    entry.turns = Number(entry.turns || 0) + 1;
    if (entry.turns >= stickers.SERIOUS_TURNS) {
      delete map[key];
      return false;
    }
    return true;
  }

  /**
   * 这一轮要不要在尾部提醒她“带一张”。
   * 明确索要优先；严肃窗口内不催；其余按 sticker.demandChance。
   */
  stickerDemandFor({ state, uid, text, nowMs } = {}) {
    // 总闸关着就不参与；有没有图交给 persona（图库空时不会出现表情包块，也不会加尾部提示）。
    if (!stickers.isOn(this.config)) return false;
    const clean = String(text || '');
    if (stickers.isStickerRequest(clean)) {
      if (state && uid) {
        const map = state.seriousByUser;
        if (map) delete map[String(uid)];
      }
      return true;
    }
    const serious = this.updateSeriousState(state || {}, uid, clean, nowMs);
    // 只拦真正的难过/求助；对喷和“认真讨论”不拦：讨论状态会持续 10 分钟，拿它当闸门会把整段闲聊都压成 0。
    if (serious) return false;
    const raw = Number(this.config.sticker && this.config.sticker.demandChance);
    const chance = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.7;
    return this.rng() < chance;
  }

  finalize(decision, text, { error = false, longChat = false } = {}) {
    text = String(text == null ? '' : text).trim();
    // 表情包标记 [[sticker:分类]]：发哪一类由模型决定。标记必须从正文里剥干净，
    // 没闭合的半截也要清掉，绝不能漏给用户看到（也不能因此吞掉正文）。
    const stickerMark = stripStickerMarks(text);
    if (stickerMark.category && decision) decision.stickerCategory = stickerMark.category;
    text = stickerMark.text;
    // 正文里的 emoji 剥出来，单独发一条
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{FE0F}]/gu;
    const foundEmoji = (text.match(emojiRe) || []).join('');
    if (foundEmoji) text = text.replace(emojiRe, '').replace(/[ \t]+$/g, '').trim();
    // 去掉波浪号、句号、感叹号，像真人打字一样干净
    text = text.replace(/[~～]+/g, '').replace(/[。！!]+/g, '。').replace(/[ \t]{2,}/g, ' ').trim();
    // 脏话换成年轻人的说法（对喷时保留原样，不然吵起来没劲）
    const fighting = Boolean(decision && decision.msg && decision.msg.fight) || (decision && decision.reason === 'clapback');
    if (!fighting) {
      // 「草」只在整句被当成语气词时才软化：草 / 草，/ 草！ 都要换，
      // 但「草莓」「草地」「草案」这类正常词不能动（以前 ^草 一网打尽，草莓都变我去莓）。
      // 用前瞻保留后面的标点，替换后读起来才是「我去，明天见」而不是「我去明天见」。
      text = text.replace(/我操|我靠|草泥马|操你/g, '我去').replace(/卧槽|卧超|我超|我焯|我擦/g, '我去，').replace(/^草(?=[，,。！!？?…、\s]|$)/g, '我去');
    }
    // 弱模型爱说客服话，直接掐掉（免费模型尤其明显）
    const serviceTone = /(有什么(我)?能?可以?帮(你|您)的?吗?|需要我帮(你|您)|希望(这)?能帮到你|还有什么可以帮|作为一个(?:AI|语言模型)|随时告诉我)/;
    if (serviceTone.test(text) && !fighting) {
      const kept = text.split(/[，,。；;\n]/).map((s) => s.trim()).filter((s) => s && !serviceTone.test(s)).join('，').trim();
      if (kept.length >= 2) text = kept;
    }
    // 对方没聊吃的，就别把话题硬拐到米饭上；整条都在说饭就干脆不发
    const riceRe = /(大白饭|白米饭|米饭)/;
    const foodTopic = /(吃|饭|饿|干饭|外卖|好吃|零食|宵夜|早餐|午餐|午饭|晚餐|晚饭|食堂|菜|煮|炒|泡面|下厨|厨)/;
    const userText = String((decision && decision.msg && (decision.msg.cleanText || decision.msg.text)) || '');
    if (riceRe.test(text) && !foodTopic.test(userText)) {
      const kept = text.split(/[，,。；;\n]/).map((s) => s.trim()).filter((s) => s && !riceRe.test(s)).join('，').trim();
      text = kept.length >= 2 ? kept : '';
    }
    // 对喷时不许认输：模型一旦说软话，换成库里的狠话
    if (fighting && persona.SOFT_FIGHT_RE.test(text)) {
      const dirty = Boolean(decision && decision.msg && decision.msg.fightDirty);
      const line = persona.clapbackPick(dirty ? ['重', '爹味', '反问'] : ['轻', '典', '反问'], this.rng);
      if (line) text = line;
    }
    if (!decision || !decision.key || !text) return [];
    // handle() 要用最终文本当 reply，否则「软话被换掉」对外还是原文
    decision.finalText = text;
    // 最后的兜底：还在复读就整句重来，不能把别人的话或自己上一句原样发回去
    const heardList = (decision && decision.heardList) || [String((decision && decision.msg && (decision.msg.cleanText || decision.msg.text)) || '')];
    const ownList = (decision && decision.ownList) || [];
    if (!(decision && decision.allowEcho) && (heardList.some((h) => isEcho(text, h)) || ownList.some((h) => isEcho(text, h)))) {
      const fightingNow = Boolean(decision && decision.msg && decision.msg.fight);
      const line = fightingNow
        ? persona.clapbackPick(['重', '爹味', '反问'], this.rng)
        : (this.rng() < 0.5 ? '你说呢' : '这话我听着都替你尴尬');
      if (line) text = line;
      decision.finalText = text;
    }
    const msg = decision.msg || {};
    // L3：开火了却说不清对方骂了啥（没引用原话片段）→ 大概率是自作多情，降级成一句「？」
    // 只对「没被叫到、只在群里听到脏话就开火」的情况做原话校验；
    // @她/点名的对喷不需要证明，别再把她嘴堵上。
    const autoFight = Boolean(msg.fight) && !msg.isMaster && String(msg.fightReason || '') === 'insulted';
    // 只在「连她名字都没提」的自动开火时校验；点名了就是在说她，别把人嘴堵上
    if (autoFight && !namedHerIn(msg.cleanText || msg.text || '') && features.isOn(this.config, 'fightQuoteCheck')) {
      const rawHeard = String(msg.cleanText || msg.text || '');
      const norm = (x) => String(x || '').replace(/[\s\p{P}\p{S}]/gu, '');
      const heardCore = norm(rawHeard);
      const replyCore = norm(text);
      let hit = false;
      for (let i = 0; i + 3 <= heardCore.length; i += 1) {
        if (replyCore.includes(heardCore.slice(i, i + 3))) { hit = true; break; }
      }
      if (!hit) {
        this.logger && this.logger.warn('开怼缺少原话依据，降级为「？」：' + String(text).slice(0, 30));
        text = '？';
        decision.finalText = text;
      }
    }
    // 主人告状说有人骂他：她在替主人出头，骂的是别人，不适用「对主人不许带脏字」
    if (msg.fightTarget && msg.fightTarget.name) {
      const name = msg.fightTarget.name;
      if (!String(text).includes(name)) {
        const attack = persona.clapbackPick(['重', '爹味', '反问'], this.rng) || '你算什么东西';
        text = `${name}，${attack}`;
        decision.finalText = text;
      }
    } else if (msg.isMaster) {
      const roastOn = Boolean(this.config.persona && this.config.persona.masterRoast);
      // 只有主人真的在数落她时才互怼；主人说「我生气了」这种要哄
      const masterSaid = String((decision.msg && (decision.msg.cleanText || decision.msg.text)) || '');
      const scolded = /(笨|傻|蠢|演我|废物|垃圾|烦|滚|闭嘴|特么|没用|不行|慢|搞错|到底|说了几遍)/.test(masterSaid);
      const rude = roastOn
        ? /(你妈|你爹|你他妈|他妈|傻逼|婊|操你|去死)/
        : /(你妈|你爹|你他妈|他妈|傻逼|狗东西|废物|滚蛋|滚出去|闭上你的嘴|没教养)/;
      const apology = /(对不起|抱歉|我错了|我知道错了|我知错|是我不对|下次一定|是我没做好|我会努力)/;
      const tooHostile = /(你算老几|贵物|小丑|废物|滚蛋|滚出去|闭嘴)/;
      const pickRoast = () => {
        const lines = persona.MASTER_ROAST_LINES || [];
        return lines.length ? lines[Math.floor(this.rng() * lines.length)] : '主人你骂我也没用，活儿还得我干';
      };
      // 已经按 ID 认证过主人，就不许再把 TA 当外人：
      // 模型偶尔还会顺着旧语气说「不是」「冒充」「就一个名字罢了」，直接改成认下来
      const denyMaster = /(不是你的?主人|不是你就对|冒充|自封|没你这号|认主系统|系统.{0,6}不认|不认你|就一个名字|光说没用|凭什么信你)/;
      if (denyMaster.test(text)) {
        this.logger && this.logger.warn('对主人说了否认身份的话，改掉：' + String(text).slice(0, 30));
        text = '是我主人啊，这还用问。';
        decision.finalText = text;
      }
      if (rude.test(text)) {
        this.logger && this.logger.warn('对主人回嘴越线，改掉：' + String(text).slice(0, 30));
        text = roastOn && scolded ? pickRoast() : '主人你骂我我也得听着，这次是我没做好';
        decision.finalText = text;
      } else if (roastOn && scolded && (apology.test(String(text)) || tooHostile.test(String(text)))) {
        // 主人在数落她，她却在道歉、或者骂得像仇人，换成撒泼式回嘴
        this.logger && this.logger.warn('主人让互怼，但语气不对，换掉：' + String(text).slice(0, 30));
        text = pickRoast();
        decision.finalText = text;
      }
    }
    // 能力标记：她自己决定要做的（[[cap:bili.watch]]）——标记不发给对方，执行放后台
    let capIds = [];
    try {
      capIds = capabilities.detect(text);
      if (capIds.length) {
        text = capabilities.strip(text) || '好，我去做。';
        decision.finalText = text;
        this.logger && this.logger.info('[cap] 收到能力标记：' + capIds.join(','));
      }
    } catch (err) {
      this.logger && this.logger.warn('[cap] 解析能力标记失败：' + describeError(err));
    }
    // 记一笔全局回复时间（跨会话共用），_decide 的全局闸门读它
    this.globalReplyTimes.push(this.now().getTime());
    if (this.globalReplyTimes.length > 600) this.globalReplyTimes = this.globalReplyTimes.slice(-300);
    // 字数上限只作为提示词约束（写在「本轮状态」里）；不在这里硬截断，
    // 因为截断会把语气/收尾切坏，而且设置页的本意是「让她说话短一点」，不是「切到 N 字」。
    const isGroup = msg.chatType === 'group';
    const maxChars = persona.maxCharsFor(this.config, {
      chatType: isGroup ? 'group' : 'private',
      discussion: Boolean(msg.discussion),
      longChat,
    });
    // 写库失败照常返回 bubbles：话已经生成了，不能因为落库失败把回复丢了
    try {
      this.store.appendMessage(decision.key, {
        role: 'assistant',
        name: this.config.persona.name,
        text,
        ts: this.now().getTime(),
        error,
      });
    } catch (err) {
      this.logger && this.logger.error('写入回复失败（照常发送）：' + describeError(err));
    }
    // 聊天后钩子：只记「可能晚点更新日记」，真正写要等闲下来（回复优先）
    try {
      if (typeof this.afterChat === 'function') this.afterChat({ key: decision.key, chatType: msg.chatType });
    } catch (err) {
      this.logger && this.logger.warn('[diary] 聊天后钩子失败：' + describeError(err));
    }
    // 能力执行：不阻塞这条回复，后台跑；结果会记进「你最近做过的」
    if (capIds.length && typeof this.runCapabilities === 'function') {
      try {
        this.runCapabilities(capIds, msg);
      } catch (err) {
        this.logger && this.logger.warn('[cap] 启动能力失败：' + describeError(err));
      }
    }
    // 每轮一个 checkpoint：重启后能知道停在哪、episode 有没有关
    try {
      this.store.checkpoint(decision.key);
    } catch (err) {
      this.logger && this.logger.error('写 checkpoint 失败（照常发送）：' + describeError(err));
    }
    // 命令路径以前在这里直接 return [text]，刚剥出来的 foundEmoji（🫧 这种）直接丢了（M28）
    if (decision.action === 'command') return foundEmoji ? [text, foundEmoji] : [text];
    const lc = this.config.chat.longChat || {};
    const maxBubbles = longChat
      ? Math.max(1, Number(lc.maxBubbles) || 4)
      : Math.max(1, Number(this.config.chat.maxBubbles) || 2);
    let bubbles;
    if (decision.action === 'reply') {
      // 按逗号/句号拆成几条短消息，每条不带标点
      const clauses = (text.match(/[^，。！？!?；;\n]+/g) || [])
        .map((s) => s.trim().replace(/^[，。！？!?；;]+|[，。！？!?；;~～…]+$/g, ''))
        .filter(Boolean);
      // 认真讨论 / 长聊是长文，标点要留着，别按逗号重排成一条条短句
      const shortChat = !longChat && !msg.discussion;
      if (clauses.length > 1 && clauses.length <= maxBubbles) {
        bubbles = clauses;
      } else if (shortChat && clauses.length > maxBubbles) {
        // 分句比气泡多：按顺序装箱，而不是退回 splitBubbles（它只认句末标点，逗号句会整条发出去）
        bubbles = persona.packClauses(clauses, maxBubbles);
      } else {
        bubbles = persona.splitBubbles(text, { maxChars, maxBubbles })
          .map((b) => String(b || '').trim().replace(/[~～]+$/g, '').replace(/[。！!…]+$/g, ''))
          .filter(Boolean);
      }
    } else {
      bubbles = persona.splitBubbles(text, { maxChars, maxBubbles }).map((b) => String(b || '').trim()).filter(Boolean);
    }
    // emoji / 颜文字单独一条发，不粘在句末。
    // 以前回加和「颜文字用量」概率绑在一起（M28）：chance=0（关/吵架模式）时模型自带的
    // emoji 被剥掉就再也回不来。现在解耦：模型自带的 emoji 无论概率多少都按原设计
    // 回加成单独一条气泡，只有「随机补表情」才看概率。
    const chance = persona.emojiChanceFor(this.config);
    let extra = foundEmoji || '';
    if (!error && decision.action === 'reply' && !extra && chance > 0 && this.rng() <= chance) {
      // 颜文字和 emoji 各一半，这样「颜文字用量」调高后真的能看到颜文字
      extra = this.rng() < 0.5
        ? persona.kaomojiPick(this.rng)
        : ['🐋', '🥺', '😭', '✨', '💧', '🫧', '🍚'][Math.floor(this.rng() * 7)];
    }
    if (extra) {
      // 遵守 maxBubbles：气泡已经满了就并到最后一条，别偷偷多发一条
      if (bubbles.length < maxBubbles) bubbles.push(extra);
      else if (bubbles.length) bubbles[bubbles.length - 1] = (bubbles[bubbles.length - 1] + ' ' + extra).trim();
    }
    return bubbles;
  }

  /**
   * 非流式的完整处理，给微信/抖音网关用。
   * @returns {{action: string, reply?: string, bubbles?: string[], reason: string, commandType?: string}}
   */
  async handle(rawMsg, { signal, localWechat = false } = {}) {
    // M21：同一会话串行、不同会话并发。
    // 网关会并发调 handle，而 decide() 里多处 await 之间读改写共享 state，
    // 同会话两条消息并发处理会互相覆盖计数、双回复（CHANGELOG 的并发漏拦即此类）。
    const chainKey = this.sessionKey(this.normalize(rawMsg));
    const prev = this._handleChains.get(chainKey) || Promise.resolve();
    const run = prev.then(() => this._handleOnce(rawMsg, { signal, localWechat }));
    // 链尾留在表里给后来者排队；跑完（成功或失败）把自己清掉，别把 Map 越攒越大
    const guard = run.then(() => null, () => null);
    this._handleChains.set(chainKey, guard);
    try {
      return await run;
    } finally {
      if (this._handleChains.get(chainKey) === guard) this._handleChains.delete(chainKey);
    }
  }

  /** 读一个链接并记账；失败也返回一句说明，绝不把异常抛给主流程 */
  async readLink(url, key) {
    try {
      const info = await this.linkReader(url);
      const text = links.formatForPrompt(info);
      this.logger && this.logger.info(`读取链接：${url} → ${info && info.ok ? 'ok' : (info && info.error) || 'failed'}`);
      const title = String((info && (info.title || info.site)) || '').slice(0, 60);
      this.store.appendEvent(key, {
        type: 'link',
        detail: title ? `${url.slice(0, 80)} → ${title}` : url.slice(0, 120),
        status: info && info.ok ? 'ok' : 'failed',
      });
      return text;
    } catch (err) {
      this.logger && this.logger.warn('读取链接失败：' + describeError(err));
      this.store.appendEvent(key, { type: 'link', detail: url.slice(0, 120), status: 'failed' });
      return `对方发了一个链接（${url}），但读取失败。`;
    }
  }

  /** handle 的实际处理体，由 handle() 按会话串行调用（不同会话仍然并发） */
  async _handleOnce(rawMsg, { signal, localWechat } = {}) {
    let decision;
    // 先处理「写/改/继续写故事」的聊天请求（改完再生成回复）
    let storyNote = '';
    try {
      storyNote = await this.handleStoryRequest(rawMsg);
    } catch (err) {
      this.logger?.warn?.('[story] 聊天触发写故事失败：' + describeError(err));
    }
    try {
      decision = await this.decide(rawMsg, { storyNote });
    } catch (err) {
      // 结构证据 + 堆栈：光看 stack 只能知道哪一行，不知道是配额、磁盘还是网络
      this.logger && this.logger.error('处理消息出错：' + describeError(err) + '\n' + ((err && err.stack) || ''));
      return { action: 'ignore', reason: 'error' };
    }
    if (decision.action === 'ignore') {
      this.logger?.info('[pipeline] result=skip reason=' + String(decision.reason || 'unspecified') + ' search=not_reached delivery=not_reached');
      try { this.store.checkpoint(decision.key); } catch { /* 忽略的消息也要留断点 */ }
      return { action: 'ignore', reason: decision.reason };
    }
    if (decision.action === 'command') {
      const bubbles = this.finalize(decision, decision.text);
      return { action: 'reply', reply: decision.text, bubbles, reason: 'command', commandType: decision.commandType };
    }
    // 私聊的直接请求由程序处理，避免模型漏写标记或误报已送达。
    const msg = decision.msg;
    // 之前 _handleOnce 里漏了 nowMs：recordSelfFacts / 搜索引用统计会被 catch 静默吞掉
    const nowMs = Date.now();
    const stickerRequest = localWechat && msg?.platform === 'wechat' && msg.chatType === 'private'
      && stickers.isOn(this.config)
      && /^(?:请|麻烦)?\s*(?:给我|帮我)?\s*(?:发(?:给我)?|来|甩|丢)\s*(?:一?[个张]|点)?\s*(?:(傲娇|炸毛|开心)(?:的)?\s*)?(?:表情包|表情|动图|贴纸|梗图)(?:吧|呗|嘛|呀|啊|吗)?[\s。！!？?~～]*$/.exec(String(msg.text || '').trim());
    if (stickerRequest) {
      const sticker = this.stickerFor({ msg, stickerCategory: stickerRequest[1] });
      const reply = sticker ? '给你挑了一张' : '这次没能排上表情包，可能没图或上一张还在发送';
      const bubbles = this.finalize(decision, reply);
      return { action: 'reply', reply, bubbles, reason: 'sticker_request', ...(sticker ? { sticker } : {}) };
    }
    let text = '';
    // 本轮从哪个 usage 水位开始：复读重写 / 半窗 / 降级重试都会再调一次模型，
    // 结束时按水位累加，只记最后一次会把前几次的钱漏掉。
    const usageMark = Number(this.llm && this.llm.usageSeq) || 0;
    try {
      if (decision.canned) {
        text = decision.canned;
      } else if (decision.mock) {
        text = decision.text;
      } else {
        text = await this.llm.complete({ system: decision.system, turns: decision.turns, signal, webSearch: this._webSearchEnabled() });
        // 模型有时候只会把别人说过的话复读一遍，或者重复自己上一句，这种重写一次
        const heardList = this.recentHeard(decision);
        const ownList = this.recentOwn(decision);
        decision.heardList = heardList;
        decision.ownList = ownList;
        const repeatsSomeone = heardList.some((h) => isEcho(text, h));
        const repeatsSelf = ownList.some((h) => isEcho(text, h));
        const reasks = reasksTopic(text, ownList, heardList);
        // 复用上次联网事实回答同一问题时，答案本来就会和上次很像，不按“复读”处理
        const cachedAnswer = Boolean(decision.msg && decision.msg.searchPlan && decision.msg.searchPlan.cached);
        if (!cachedAnswer && (repeatsSomeone || repeatsSelf || reasks)) {
          const why = reasks
            ? '又在追问刚聊过、对方还没接的话茬'
            : (repeatsSelf ? '在重复你自己刚才说过的话' : '在复读别人的话');
          this.logger && this.logger.warn('回复' + why + '，重写一次：' + String(text).slice(0, 30));
          try {
            const retry = await this.llm.complete({
              system: decision.system + '\n\n【重写要求】你刚才的回答' + why + '，不合格。现在重写：换一个说法，给出新的信息或明确态度；不能出现对方原句，也不能重复你上面说过的话，更不能把刚问过、对方没接的话茬再问一遍。',
              turns: decision.turns,
              signal,
              webSearch: this._webSearchEnabled(),
            });
            // 只有重写合格才采用（M18）：以前不合格时 `else text = retry || text` 照样把
            // 还在复读的 retry 发出去，这道校验形同虚设；不合格就保留原文，finalize 里
            // 还有第二道 echo 兜底。
            if (retry && !heardList.some((h) => isEcho(retry, h)) && !ownList.some((h) => isEcho(retry, h))
              && !reasksTopic(retry, ownList, heardList)) text = retry;
          } catch { /* 重写失败就沿用原文，后面还有兜底 */ }
        }
      }
    } catch (err) {
      // （errText 以前叫 rawMsg，把 handle 的入参 rawMsg 遮蔽了（L12），改个名）
      const errText = String((err && err.message) || '');
      const blocked = /敏感|不安全|安全|内容/.test(errText) && /400/.test(errText);
      // 带上模型和结构证据：光一句「生成回复失败」分不清是额度、超长、审核还是空响应
      this.logger && this.logger.error(
        `生成回复失败 [${(this.llm && this.llm.provider) || '?'}|${(this.llm && this.llm.model) || '?'}]：${describeError(err)}`
      );
      let retried = null;
      // 上下文超长：砍掉一半 turns 只重试一次，保留当前消息；不要退化成只发当前一句。
      if (isContextLengthError(err) && this.shrinkTurnsForContext(decision)) {
        try {
          retried = await this.llm.complete({ system: decision.system, turns: decision.turns, signal, webSearch: this._webSearchEnabled() });
          this.logger && this.logger.warn('上下文超长，半窗重试成功');
        } catch (err2) {
          this.logger && this.logger.error('半窗重试仍失败：' + describeError(err2));
        }
      }
      // 钥匙失效 / 额度用完（429）/ 模型名不可用（404）→ 切到存过 Key 的备用服务商再试一次。
      // 千问的 qwen-turbo 免费额度经常先耗尽，用户会以为「Key 不能用」，这里直接兜住。
      const canFallback =
        /401|invalid|api key|Unauthorized|密钥|令牌/i.test(errText) ||
        /\b429\b|rate.?limit|exceeded your current request limit/i.test(errText) ||
        (/\b404\b/.test(errText) && /model/i.test(errText));
      if (!retried && canFallback && typeof this.llm.switchFallback === 'function') {
        const switched = this.llm.switchFallback();
        if (switched) {
          try {
            retried = await this.llm.complete({ system: decision.system, turns: decision.turns, signal, webSearch: this._webSearchEnabled() });
            this.logger && this.logger.warn(`已切到备用服务商 ${switched.label} 并重试成功`);
          } catch (err2) {
            this.logger && this.logger.error('备用服务商也失败了：' + describeError(err2));
          }
        }
      }
      if (!retried && blocked) {
        try {
          const sys = sanitizeForModel(decision.system || '');
          const cur = sanitizeForModel((decision.msg && (decision.msg.cleanText || decision.msg.text)) || '');
          retried = await this.llm.complete({ system: sys, turns: cur ? [{ role: 'user', content: cur }] : [], signal, webSearch: this._webSearchEnabled() });
          this.logger && this.logger.warn('内容审核拦截，已丢掉历史用精简上下文重试成功');
        } catch (err2) {
          this.logger && this.logger.error('精简重试仍失败：' + describeError(err2));
        }
      }
      if (retried) {
        text = retried;
      } else {
        const friendly = blocked
          ? '这话我不敢接，换个说法'
          : (err instanceof LlmError ? err.userMessage : '呜…深海线路打结了，等会儿再来找人家嘛');
        this.finalize(decision, friendly, { error: true });
        return { action: 'reply', reply: friendly, bubbles: [friendly], reason: 'llm_error', error: true };
      }
    }
    text = String(text == null ? '' : text).trim();
    // 联网核验的交付检查：该搜的题，回答要带来源/时间，或明确说没查到；否则补写一次
    let searchCited = false;
    let searchNeeded = false;
    try {
      const plan = decision.msg && decision.msg.searchPlan;
      searchNeeded = Boolean(plan && plan.need);
      if (searchNeeded) {
        searchCited = searchTriggers.hasCitation(text);
        const requireCitation = !(this.config.websearch && this.config.websearch.requireCitation === false);
        if (!searchCited && requireCitation && !decision.canned && !decision.mock) {
          this.logger && this.logger.warn('[search] 该联网核验的回答没带出处/没连上，补写一次');
          try {
            const retry = await this.llm.complete({
              system: decision.system + '\n\n【必须补出处】刚才的回答没有给出联网核验的来源或时间，也没有明确说“没查到”。请先用搜索工具核验后再答；回答里自然带来源与时间（如“据 12 月 14 日…报道”），或者明确说“没查到最新”。不要编来源，别说“根据搜索结果”。',
              turns: decision.turns,
              signal,
              webSearch: this._webSearchEnabled(),
            });
            if (retry && String(retry).trim()) {
              text = String(retry).trim();
              searchCited = searchTriggers.hasCitation(text);
            }
          } catch { /* 重写失败就保留原回答 */ }
        }
      }
    } catch { /* 交付检查失败不影响回复 */ }
    this.recordUsage(decision, this.usageSince(usageMark));
    const longChat = Boolean(decision.longChat);
    // 她说的自己的事写进 life：换会话问「你今天吃啥了」也能答上来
    try {
      if (decision.msg) recordSelfFacts(this.config, text, decision.msg.chatType, new Date(nowMs), this.logger, decision.msg.text || '');
    } catch { /* 入档失败不影响回复 */ }
    // 长聊时如果模型还是只回一句，再要一次（只重试一次，失败就用原文）
    if (longChat && String(text || '').length < 40) {
      try {
        const more = await this.llm.complete({
          system: decision.system,
          turns: decision.turns,
          signal,
          webSearch: this._webSearchEnabled() && Boolean(decision.msg && decision.msg.searchPlan && decision.msg.searchPlan.need),
        });
        if (more && String(more).length > String(text).length) text = more;
      } catch { /* 重试失败用原文 */ }
    }
    if (decision.msg && decision.msg.searchPlan && decision.msg.searchPlan.cached) decision.allowEcho = true;
    const bubbles = this.finalize(decision, text, { longChat });
    if (!bubbles.length) return { action: 'ignore', reason: 'empty_reply' };
    // 群里骂人时要真 @ 到对方：优先用靶子，其次看正文开头有没有 @名字
    const finalText = decision.finalText || text;
    // 记引用率；带出处、且不是“没查到”的回答沉淀为可复用事实（同话题短时间内不再重复搜）
    try {
      const plan = decision.msg && decision.msg.searchPlan;
      if (plan) {
        searchStats.noteCitation({ dataDir: this._dataDir(), now: new Date(nowMs), need: searchNeeded, cited: searchCited, query: plan.need ? (plan.query || '') : '' });
        // 时效很紧（今天/最新/价格）的回答不沉淀：下次必须现查，存了也用不上
        if (searchNeeded && searchCited && plan.query && plan.fresh !== 'strict'
          && !/(查不到|没查到|没搜到|没找到|搜不到|不确定|没有最新|暂无|未能确认|无法确认)/.test(finalText)) {
          searchFacts.remember(this._dataDir(), { query: plan.query, text: finalText, at: new Date(nowMs) });
        }
      }
    } catch { /* 统计失败不影响发送 */ }
    const atMatch = finalText.match(/^@\s*([^\s，,：:！!？?。]+)/);
    const mention = (decision.msg && decision.msg.fightTarget && decision.msg.fightTarget.name)
      || (atMatch ? atMatch[1] : '');
    return {
      action: 'reply',
      reply: finalText,
      bubbles,
      mention: decision.msg && decision.msg.chatType === 'group' ? mention : '',
      reason: decision.reason,
      mock: decision.mock,
      // 表情包分类由模型写在正文里的标记决定，这里带出去给网关排队
      ...(decision.stickerCategory ? { stickerCategory: decision.stickerCategory } : {}),
      // 这一轮是否命中“提醒带一张”；网关用它决定 ensureSend 要不要补图
      ...(decision.msg && decision.msg.stickerDemand ? { stickerDemand: true } : {}),
    };
  }

  /**
   * 一轮结束：把这一轮所有模型调用的 usage 换算成「本轮用量」写到 bot.lastUsage，并打一条 INFO。
   * 复读重写 / 上下文半窗 / 降级重试都会再调一次模型，这里拿的是总和，不是最后一次。
   * 估算走 calibration 按 provider|model 学到的 scale；演示模式、固定话术、接口没回 usage 时不动。
   */
  recordUsage(decision, acc) {
    if (!acc || !acc.calls) return null;
    const budget = decision && decision.budget;
    const promptTokens = Math.max(0, Math.round(Number(acc.promptTokens) || 0));
    const completionTokens = Math.max(0, Math.round(Number(acc.completionTokens) || 0));
    // 命中不可能超过总输入：服务商给的数偶尔对不上，夹一下再算钱
    const cacheHitTokens = Math.min(promptTokens, Math.max(0, Math.round(Number(acc.cacheHitTokens) || 0)));
    const cacheMissTokens = Number(acc.cacheMissTokens) > 0
      ? Math.max(0, Math.round(Number(acc.cacheMissTokens)))
      : Math.max(0, promptTokens - cacheHitTokens);

    const modelInfo = this.modelContext();
    const calibration = this.calibrationEngine();
    let scale = Number(budget && budget.calibrationScale);
    if (!Number.isFinite(scale) || scale <= 0) {
      const raw = Number(
        budget && budget.estimatedPromptTokens != null ? budget.estimatedPromptTokens : (budget && budget.estimatedInputTokens),
      ) || 0;
      scale = calibration.apply(raw, modelInfo).scale;
    }
    const cmp = budget ? memoryBudget.compareUsage(budget, { promptTokens }, { scale }) : null;
    // 先按旧 scale 比较，再把真实样本喂进去，下一轮用新 scale；顺序反过来会拿刚更新的值自证。
    // 一轮调了多次模型时，总和和单轮估算对不上，喂给校准会学歪，只喂单次调用的轮次。
    const observed = cmp && acc.calls === 1
      ? calibration.observe({ rawEstimate: cmp.rawEstimatedPromptTokens, actual: cmp.actualPromptTokens, ...modelInfo })
      : null;
    const estimatedPromptTokens = cmp ? cmp.estimatedPromptTokens : 0;
    // 偏差按「估算」做分母：估算 2610、实际 2489 → +4.6%（估算偏高）
    const ratio = estimatedPromptTokens > 0 ? (estimatedPromptTokens - promptTokens) / estimatedPromptTokens : 0;
    const at = Number(acc.at) || Date.now();
    const provider = modelInfo.provider;
    const model = modelInfo.model;
    const pricing = budgetPricing.pricingFor(provider, model, new Date(at));
    const cost = pricing
      ? {
        cny: budgetPricing.costOf(pricing.price, promptTokens, cacheHitTokens, completionTokens),
        band: pricing.band,
        model: pricing.model,
      }
      : { cny: null, band: null, model: model || null };

    this.lastUsage = {
      promptTokens,
      cacheHitTokens,
      cacheMissTokens,
      completionTokens,
      hitRate: promptTokens > 0 ? cacheHitTokens / promptTokens : 0,
      rawEstimatedPromptTokens: cmp ? cmp.rawEstimatedPromptTokens : 0,
      estimatedPromptTokens,
      estimatedInputTokens: estimatedPromptTokens,
      calibrationScale: cmp ? cmp.calibrationScale : scale,
      calibratedScale: observed && observed.scale,
      ratio,
      cost,
      at,
    };
    if (cmp && cmp.warn && this.logger) {
      this.logger.warn(
        `实际用量超出估算 ${(cmp.errorRatio * 100).toFixed(1)}%`
        + `（实际 ${cmp.actualPromptTokens} / 估算 ${cmp.estimatedPromptTokens}，scale ${cmp.calibrationScale.toFixed(2)}）`
      );
    }
    if (this.logger) this.logger.info(this.describeUsage(this.lastUsage));
    return this.lastUsage;
  }

  /** 启动器「内核日志」里那一行：用量 · 命中 / 输入（命中率）/ 输出 · 估算（偏差）· 花费（有价目表才显示） */
  describeUsage(u) {
    const pct = (x) => (Number(x) * 100).toFixed(1) + '%';
    const ratio = Number(u.ratio) || 0;
    const sign = ratio >= 0 ? '+' : '';
    // 只有 deepseek-flash / deepseek-v4.1-flash 有公开价目表；其它模型不显示金额
    const price = u.cost && u.cost.cny != null
      ? ` · ¥${Number(u.cost.cny).toFixed(5)}（${u.cost.band === 'peak' ? '高峰' : '谷时'} ${u.cost.model}）`
      : '';
    return `用量 · 命中 ${u.cacheHitTokens} / 输入 ${u.promptTokens}（${pct(u.hitRate)}）/ 输出 ${u.completionTokens}`
      + ` · 估算 ${u.estimatedPromptTokens}（${sign}${(ratio * 100).toFixed(1)}%）${price}`;
  }

  /** 新一轮的 usage 累加器（只存计数，不碰正文） */
  _newUsage() {
    return {
      calls: 0,
      promptTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      completionTokens: 0,
      at: 0,
    };
  }

  /** 把一次模型调用的 usage 累加进 acc */
  _addUsage(acc, usage) {
    if (!acc || !usage) return acc;
    acc.calls += 1;
    acc.promptTokens += Number(usage.promptTokens) || 0;
    acc.cacheHitTokens += Number(usage.promptCacheHitTokens) || 0;
    acc.cacheMissTokens += Number(usage.promptCacheMissTokens) || 0;
    acc.completionTokens += Number(usage.completionTokens) || 0;
    acc.at = Math.max(acc.at, Number(usage.at) || 0);
    return acc;
  }

  /** 从 seq 水位之后的所有模型调用累加出这一轮的 usage */
  usageSince(mark) {
    const acc = this._newUsage();
    const events = this.llm && Array.isArray(this.llm.usageEvents) ? this.llm.usageEvents : [];
    const floor = Number(mark) || 0;
    for (const usage of events) {
      if (Number(usage.seq) > floor) this._addUsage(acc, usage);
    }
    return acc;
  }

  /** 切换 API Key 后调用 */
  reload() {
    if (this.llm && this.llm.reload) this.llm.reload();
  }

  stats() {
    return {
      ...this.store.summary(),
      mock: this.llm.isMock,
      model: this.llm.model,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }
}

module.exports = { Bot, extractCommand, COMMAND_HELP, isContextLengthError, detectLongChat, newsHintFor, recordSelfFacts };
