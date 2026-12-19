'use strict';

const { getByPath } = require('./objpath');

/**
 * 配置校验：一张纯数据的表 + 两个函数。
 *
 * 为什么需要它：`config.json` 现在是 20 多个顶层组的深合并，非法值会在各处
 * 被 `Number(x) || 默认` 静默吃掉 —— 用户在调试台把「历史轮数」填成 `abc`，
 * 界面上显示保存成功，实际还是旧值，只能靠猜。
 *
 * 这里只做三件事：
 *   1. 类型对不对（int / float / bool / string / enum）
 *   2. 范围对不对（min / max）
 *   3. 报错带字段路径，人能看懂
 *
 * 不改行为：合法值原样通过；非法值只报错，不偷偷改。
 */

const FIELDS = {
  // ---- 服务 ----
  'server.port': { type: 'int', min: 0, max: 65535 },
  'server.host': { type: 'string', maxLen: 255 },
  'server.allowRemote': { type: 'bool' },

  // ---- 日志 / 判定链 ----
  'log.level': { type: 'enum', values: ['debug', 'info', 'warn', 'error'] },
  'log.fileLevel': { type: 'enum', values: ['debug', 'info', 'warn', 'error'] },
  'log.trace': { type: 'bool' },
  'log.traceRaw': { type: 'bool' },

  // ---- 对话 ----
  'chat.historyTurns': { type: 'int', min: 2, max: 800 },
  'chat.groupHistoryTurns': { type: 'int', min: 2, max: 800 },
  'chat.privateMaxChars': { type: 'int', min: 4, max: 4000 },
  'chat.groupMaxChars': { type: 'int', min: 4, max: 4000 },
  'chat.maxBubbles': { type: 'int', min: 1, max: 12 },
  'chat.longChat.enabled': { type: 'bool' },
  'chat.longChat.minutes': { type: 'int', min: 1, max: 120 },
  'chat.longChat.minUserMsgs': { type: 'int', min: 1, max: 20 },
  'chat.longChat.maxChars': { type: 'int', min: 100, max: 400 },
  'chat.longChat.maxBubbles': { type: 'int', min: 1, max: 12 },
  'chat.longChat.explicitTrigger': { type: 'bool' },
  'chat.knownFacts.enabled': { type: 'bool' },
  'chat.knownFacts.hours': { type: 'int', min: 1, max: 48 },
  'chat.knownFacts.maxFacts': { type: 'int', min: 1, max: 12 },
  'chat.knownFacts.maxAsked': { type: 'int', min: 0, max: 6 },

  // ---- 采样参数 ----
  'deepseek.temperature': { type: 'float', min: 0, max: 2 },
  'deepseek.maxTokens': { type: 'int', min: 16, max: 32768 },
  'deepseek.frequencyPenalty': { type: 'float', min: -2, max: 2 },
  'deepseek.presencePenalty': { type: 'float', min: -2, max: 2 },
  // 通义千问是否先「思考」再回答：默认 false（快）；难问题想让它想一会儿就设 true。
  'deepseek.thinking': { type: 'bool' },
  'deepseek.thinkingEffort': { type: 'enum', values: ['low', 'medium', 'high'] },

  // ---- 群聊 ----
  'group.requireAt': { type: 'bool' },
  'group.freeChat': { type: 'bool' },
  'group.freeChatChance': { type: 'float', min: 0, max: 1 },
  'group.cooldownSec': { type: 'int', min: 0, max: 3600 },
  'group.maxRepliesPerMinute': { type: 'int', min: 5, max: 30 },
  'group.silentMinutes': { type: 'int', min: 1, max: 10080 },
  'group.engagedMinutes': { type: 'int', min: 1, max: 1440 },
  'group.masterAlwaysReply': { type: 'bool' },

  // ---- 表情包 ----
  // 只控制“这一轮要不要在尾部提醒她带一张”，不按概率替模型选图；0 = 只靠模型自觉。
  'sticker.demandChance': { type: 'float', min: 0, max: 1 },
  // 命中提醒的轮次，模型没写标记也由程序补一张（1.0 + 开启才约等于每轮都发）。
  'sticker.ensureSend': { type: 'bool' },
  'sticker.collect.enabled': { type: 'bool' },
  'sticker.collect.fromGroups': { type: 'bool' },
  'sticker.collect.fromPrivate': { type: 'bool' },
  'sticker.collect.skipFromMaster': { type: 'bool' },
  'sticker.collect.maxPerDay': { type: 'int', min: 0, max: 500 },
  'sticker.collect.maxFileBytes': { type: 'int', min: 1024, max: 8 * 1024 * 1024 },
  'sticker.collect.dhashDistance': { type: 'int', min: 0, max: 64 },
  'sticker.collect.sameFormatOnly': { type: 'bool' },
  'sticker.collect.minConfidence': { type: 'float', min: 0, max: 1 },
  'sticker.collect.pendingTtlDays': { type: 'int', min: 0, max: 365 },
  'sticker.collect.allowNewCategories': { type: 'bool' },
  'sticker.collect.classifyDelaySec': { type: 'int', min: 0, max: 3600 },
  'capabilities.enabled': { type: 'bool' },
  'capabilities.maxPerDay': { type: 'int', min: 0, max: 100 },

  // ---- B 站养鱼（只读）----
  'bili.cookie': { type: 'string', maxLen: 4000 },
  'bili.night.skipChance': { type: 'float', min: 0, max: 1 },
  'bili.night.maxVideos': { type: 'int', min: 1, max: 20 },
  'bili.night.maxWakesPerDay': { type: 'int', min: 1, max: 10 },
  'bili.night.jitterMinutes': { type: 'int', min: 0, max: 240 },
  'bili.night.maxMinutes': { type: 'int', min: 1, max: 240 },
  'bili.share.enabled': { type: 'bool' },
  'bili.share.minScore': { type: 'float', min: -20, max: 40 },
  'bili.share.daily': { type: 'int', min: 0, max: 20 },
  'bili.share.minGapMinutes': { type: 'int', min: 0, max: 1440 },
  'bili.share.silentAfterDays': { type: 'int', min: 0, max: 60 },
  'bili.share.card': { type: 'bool' },
  'bili.share.maxAttempts': { type: 'int', min: 1, max: 5 },
  'bili.share.retryDelayMinutes': { type: 'int', min: 1, max: 120 },
  'bili.frames.enabled': { type: 'bool' },
  'bili.frames.minScore': { type: 'int', min: 0, max: 100 },
  'bili.frames.grid': { type: 'string', maxLen: 8 },
  'bili.frames.tile': { type: 'int', min: 240, max: 1280 },
  'bili.frames.maxPerRun': { type: 'int', min: 0, max: 2 },
  'bili.frames.maxMinutes': { type: 'int', min: 1, max: 120 },
  'bili.frames.descriptionChars': { type: 'int', min: 80, max: 1000 },
  'bili.risk.minGapMs': { type: 'int', min: 0, max: 10000 },
  'bili.risk.readHourly': { type: 'int', min: 0, max: 5000 },
  'bili.risk.readDaily': { type: 'int', min: 0, max: 50000 },
  'bili.risk.writeHourly': { type: 'int', min: 0, max: 500 },
  'bili.risk.writeDaily': { type: 'int', min: 0, max: 5000 },
  'bili.risk.writeGapSec': { type: 'int', min: 0, max: 3600 },
  'bili.diary.enabled': { type: 'bool' },
  'bili.diary.digestTokens': { type: 'int', min: 50, max: 2000 },
  'bili.diary.maxCharsPerDay': { type: 'int', min: 0, max: 20000 },
  'bili.diary.maxEntriesPerDay': { type: 'int', min: 1, max: 50 },
  'bili.diary.maxRewritesPerDay': { type: 'int', min: 0, max: 50 },
  'bili.diary.maxOutputTokens': { type: 'int', min: 800, max: 8000 },
  'bili.diary.chatChance': { type: 'float', min: 0, max: 1 },
  'bili.diary.chatIdleSeconds': { type: 'int', min: 0, max: 3600 },
  'bili.diary.chatMinGapMinutes': { type: 'int', min: 0, max: 1440 },
  'bili.style.enabled': { type: 'bool' },
  'bili.weekly.enabled': { type: 'bool' },
  'bili.weekly.weekday': { type: 'int', min: 0, max: 6 },
  'bili.weekly.hour': { type: 'int', min: 0, max: 23 },
  'bili.write.enabled': { type: 'bool' },

  // ---- 记忆（旧键，运行时只读 constants.js）----
  // 唯一生效的可调项：对话预算（不含 system prompt）。没有上限：
  // 启动器里可以用输入框手填任意值，但 system + 它超过 hardTotalTokens（64,000）时会被拒绝，
  // 那个提示由 /api/budget/estimate 的 overHardLimit 在界面上提前给出来。
  'memory.dialogueBudget': { type: 'int', min: 1000 },
  // 长期记忆回忆（旧对话原文/旧 episode）token 预算；0 = 关闭
  'memory.recallTokens': { type: 'int', min: 0, max: 2000 },
  'memory.recallExpand': { type: 'bool' },
  'memory.maxSessions': { type: 'int', min: 1, max: 10000 },
  'memory.maxMessages': { type: 'int', min: 2, max: 2000 },
  'memory.maxNotesPerUser': { type: 'int', min: 0, max: 200 },

  // ---- 管理员 / 主动搭话 ----
  'admin.minutes': { type: 'int', min: 1, max: 1440 },
  'care.enabled': { type: 'bool' },
  'life.enabled': { type: 'bool' },
  'life.profession': { type: 'string', max: 40 },
  'life.travelEveryWeeks': { type: 'int', min: 1, max: 12 },
  'life.shareWithChat': { type: 'bool' },
  'life.chatWriteBack': { type: 'bool' },
  'story.enabled': { type: 'bool' },
  'story.title': { type: 'string', max: 40 },
  'story.weekly': { type: 'bool' },
  'story.episodeDueDay': { type: 'int', min: 0, max: 6 },
  'story.useHotNews': { type: 'bool' },
  'story.emotions': { type: 'bool' },
  'care.everyMinutes': { type: 'int', min: 1, max: 1440 },

  // ---- 联网 / 链接 ----
  'links.enabled': { type: 'bool' },
  'links.timeoutMs': { type: 'int', min: 1000, max: 60000 },
  'websearch.enabled': { type: 'bool' },
  // 官方托管联网搜索（deepseek_web_search 工具）：true 时 deepseek-flash 由 DeepSeek 服务端
  // 自动搜索并附引用；false 则完全不声明该工具。有额外费用（搜索约 5 元/千次）。
  'websearch.native': { type: 'bool' },
  // 语义路由（每句话先问一次模型「要不要联网」）：不配时只在像问句/命中事实词时才问；
  // true 则每句都问（更准，每句多 ~2 秒）；false 则完全按关键词。
  'websearch.semanticRoute': { type: 'bool' },
  // 主动联网：proactive=false 只保留「明确要求查 + 天气/热搜」；searchRatio 控制灰区多积极
  'websearch.proactive': { type: 'bool' },
  'websearch.searchRatio': { type: 'enum', values: ['conservative', 'balanced', 'high'] },
  'websearch.routerCacheMinutes': { type: 'int', min: 0, max: 240 },
  'websearch.dailyLimit': { type: 'int', min: 0, max: 5000 },
  'websearch.perChatCooldownSec': { type: 'int', min: 0, max: 600 },
  'websearch.queryMaxChars': { type: 'int', min: 10, max: 200 },
  'websearch.strictDays': { type: 'int', min: 1, max: 30 },
  'websearch.normalDays': { type: 'int', min: 1, max: 365 },
  'websearch.requireCitation': { type: 'bool' },
  'websearch.factTtlMinutes': { type: 'int', min: 0, max: 1440 },
  // 环境块（提示词里的 <env>）：地点只到区，时区留空就用系统自己的。
  // 太长的地址一定是把门牌粘进来了，直接拒掉，别等到拼提示词时才截断。
  'env.location': { type: 'string', maxLen: 40 },
  'env.timezone': { type: 'string', maxLen: 64 },
  // 自动探测所在地（Windows 定位服务优先）；false = 只用手填和 websearch.city
  'env.autoDetect': { type: 'bool' },
  // ---- 小红书（总开关在 features.xhs）----
  'xhs.url': { type: 'string', maxLen: 255 },
  'xhs.token': { type: 'string', maxLen: 255 },
  'xhs.timeoutMs': { type: 'int', min: 5000, max: 600000 },
  'xhs.requireConfirm': { type: 'bool' },
  'xhs.maxPublishPerDay': { type: 'int', min: 0, max: 100 },
  // ---- 提醒（规则字段和 care 对齐，配置独立）----
  'reminder.enabled': { type: 'bool' },
  'reminder.maxPerDay': { type: 'int', min: 0, max: 200 },
  'reminder.quietAfterMinutes': { type: 'int', min: 0, max: 1440 },

  // ---- 存储 ----
  'storage.mediaKeepDays': { type: 'int', min: 1, max: 365 },
  'storage.mediaMaxMB': { type: 'int', min: 10, max: 100000 },

  // ---- 微信桥接（bridge/engine.py 直接读这几个）----
  'wechat.backgroundSend': { type: 'bool' },
  'wechat.keyboardFallback': { type: 'bool' },
  'wechat.quoteReply': { type: 'bool' },
  'wechat.accountGuard': { type: 'bool' },
  'wechat.loginAssist': { type: 'bool' },
  'wechat.catchUpSec': { type: 'int', min: 0, max: 7200 },
  'wechat.bgSend.enabled': { type: 'bool' },
  'wechat.bgSend.charGapMs': { type: 'int', min: 20, max: 80 },
  // 后台通道的固定等待（秒，见 bridge/bg_sender.py 的 TIMING）：默认值线上实测过，
  // 放出来是为了「想快一点」不用改代码；0 也合法（=完全不等）。
  'wechat.bgSend.timing.gatePulse': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.unhide': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.spiSettle': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.gateWait': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.focusGap': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.clickSettle': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.pollSwitch': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.sendEnabled': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.afterClick': { type: 'float', min: 0, max: 3 },
  'wechat.bgSend.timing.verifyPoll': { type: 'float', min: 0, max: 3 },
  // 后台通道 WM_CHAR 的编码语义：4.1 及以前按 GBK 字节、4.2+ 按 UTF-16 码元。
  // auto = 按版本自动；版本识别不出来时可以在「微信桥接」页手动钉死。
  'wechat.bgSend.charMode': { type: 'enum', values: ['auto', 'utf16', 'gbk'] },
  'wechat.bgSend.verify': { type: 'bool' },
  'wechat.bgSend.fallbackToForeground': { type: 'bool' },
  'wechat.bgSend.stripUnencodable': { type: 'bool' },
  'wechat.bgSend.unhideWindow': { type: 'bool' },
  'wechat.pipelineWorkers': { type: 'int', min: 1, max: 16 },
  'wechat.pipelineQueueLimit': { type: 'int', min: 1, max: 32 },
};

const BOOLISH = new Set(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', '开', '关']);

function describe(expected) {
  switch (expected.type) {
    case 'int':
    case 'float':
      return `${expected.type === 'int' ? '整数' : '数字'}${expected.min !== undefined ? `（${expected.min}~${expected.max}）` : ''}`;
    case 'bool':
      return 'true / false';
    case 'string':
      return '字符串';
    case 'enum':
      return `以下之一：${(expected.values || []).join(' / ')}`;
    default:
      return expected.type;
  }
}

/** 校验单个值；返回错误文字，或 null 表示通过。 */
function checkValue(value, spec) {
  if (spec.type === 'bool') {
    if (typeof value === 'boolean') return null;
    // 老配置里有写成字符串的 "false"；只要值本身合法就放行
    if (typeof value === 'string' && BOOLISH.has(value.trim().toLowerCase())) return null;
    if (value === 1 || value === 0) return null;
    return `应该是 ${describe(spec)}，实际是 ${JSON.stringify(value)}`;
  }
  if (spec.type === 'int') {
    const n = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(n) || !Number.isInteger(n)) return `应该是整数，实际是 ${JSON.stringify(value)}`;
    if (spec.min !== undefined && n < spec.min) return `不能小于 ${spec.min}（实际 ${n}）`;
    if (spec.max !== undefined && n > spec.max) return `不能大于 ${spec.max}（实际 ${n}）`;
    return null;
  }
  if (spec.type === 'float') {
    const n = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(n)) return `应该是数字，实际是 ${JSON.stringify(value)}`;
    if (spec.min !== undefined && n < spec.min) return `不能小于 ${spec.min}（实际 ${n}）`;
    if (spec.max !== undefined && n > spec.max) return `不能大于 ${spec.max}（实际 ${n}）`;
    return null;
  }
  if (spec.type === 'enum') {
    // 以前 FIELDS 里写了 enum，但 checkValue 没有这个分支，枚举字段其实从没校验过：
    // 填错值照样「保存成功」，运行时再被默认值吃掉。现在照 values 白名单严格比。
    const values = Array.isArray(spec.values) ? spec.values : [];
    const text = typeof value === 'string' ? value : String(value);
    if (values.includes(text)) return null;
    return `只能是 ${values.join(' / ')}，实际是 ${JSON.stringify(value)}`;
  }
  if (spec.type === 'string') {
    if (typeof value !== 'string') return `应该是字符串，实际是 ${JSON.stringify(value)}`;
    if (spec.maxLen && value.length > spec.maxLen) return `太长（最多 ${spec.maxLen} 个字符）`;
    return null;
  }
  return null;
}

/**
 * 校验整份配置（只看表里列出的字段，没列的不管）。
 * @returns {{path:string, message:string, value:any}[]}
 */
function validate(config) {
  const errors = [];
  for (const [dotted, spec] of Object.entries(FIELDS)) {
    const value = getByPath(config, dotted);
    if (value === undefined) continue;          // 缺省 = 用默认值，不算错
    const message = checkValue(value, spec);
    if (message) errors.push({ path: dotted, message, value });
  }
  // 功能开关：以 features 注册表为准，动态校验（新开关自动纳入）
  try {
    const features = require('./features');
    for (const entry of features.REGISTRY || []) {
      const value = getByPath(config, entry.path);
      if (value === undefined) continue;
      const message = checkValue(value, { type: 'bool' });
      if (message) errors.push({ path: entry.path, message, value });
    }
  } catch { /* features 表读不到就不校验这一块 */ }
  return errors;
}

function formatErrors(errors) {
  return errors.map((e) => `${e.path}：${e.message}`).join('；');
}

module.exports = { FIELDS, validate, checkValue, formatErrors, getByPath };
