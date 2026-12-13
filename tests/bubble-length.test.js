'use strict';

/**
 * 「每条短、可以多条」这条设计意图的回归测试。
 *
 * 背景：`privateMaxChars=15` 的本意是**单条消息**要短（像人打字），但一次可以连发 2 条。
 * 以前三处对不上：提示词把 15 字写成整轮总量；`speakingLines` 另写一份「10~30 个字」；
 * 分句数超过气泡数时 `finalize` 退回 `splitBubbles`，而后者只认句末标点，
 * 于是「我在呢，你咋啦，今天咋样」这种三段逗号句会整条发出去——最不像人的那种形态。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const persona = require('../src/persona');
const { Bot } = require('../src/pipeline/chat');
const { DEFAULT_CONFIG } = require('../src/infra/config');
const { assemblePrompt } = require('./support/prompt');

/** finalize 用到 this.rng / this.config / this.store / this.now / 全局回复时间，给个最小替身 */
function fin(text, { chat = {}, msg = {}, decision = {} } = {}) {
  const ctx = {
    rng: () => 0.5,
    logger: null,
    now: () => new Date(0),
    globalReplyTimes: [],
    config: {
      features: {},
      // emojiLevel=关：别让随机补的颜文字挤进气泡，测试只关心怎么拆
      persona: { name: '测试角色', emojiLevel: '关' },
      chat: { maxBubbles: 2, privateMaxChars: 15, groupMaxChars: 10, ...chat },
    },
    store: { appendMessage() {}, checkpoint() {} },
  };
  const d = {
    action: 'reply',
    key: 'wechat:u:test',
    msg: { platform: 'wechat', chatType: 'private', text: '原消息', cleanText: '原消息', ...msg },
    ...decision,
  };
  return Bot.prototype.finalize.call(ctx, d, text);
}

test('packClauses：分句比气泡多时按顺序装箱，不丢字、不重排', () => {
  assert.deepEqual(persona.packClauses(['我在呢', '你咋啦'], 2), ['我在呢', '你咋啦'], '分句数没超就原样');
  assert.deepEqual(persona.packClauses(['我在呢'], 2), ['我在呢']);
  assert.deepEqual(persona.packClauses([], 2), []);

  const three = persona.packClauses(['我在呢', '你咋啦', '今天咋样'], 2);
  assert.equal(three.length, 2, '3 个分句要装进 2 条');
  assert.equal(three.join('').replace(/，/g, ''), '我在呢你咋啦今天咋样', '一个字都不能丢');
  assert.ok(three.join('').startsWith('我在呢'), '顺序不能乱');

  // 分句远多于气泡数：也只发 maxN 条，剩下的并进最后一条
  const many = persona.packClauses(['一', '二', '三', '四', '五', '六', '七'], 3);
  assert.equal(many.length, 3);
  assert.equal(many.join('').replace(/，/g, ''), '一二三四五六七');

  // maxN=1 时不拆
  assert.deepEqual(persona.packClauses(['甲', '乙', '丙'], 1), ['甲，乙，丙']);
});

test('finalize：2 个分句 → 2 条（原有行为不变）', () => {
  assert.deepEqual(fin('我在呢，你咋啦'), ['我在呢', '你咋啦']);
  assert.deepEqual(fin('我在呢。你咋啦？'), ['我在呢', '你咋啦']);
});

test('finalize：3 个分句不再退化成一条长消息', () => {
  const bubbles = fin('我在呢，你咋啦，今天咋样');
  assert.equal(bubbles.length, 2, '3 个分句要拆成 2 条');
  assert.equal(bubbles.join('').replace(/，/g, ''), '我在呢你咋啦今天咋样', '拆开不能丢字');
  assert.ok(bubbles.every((b) => b.length <= 15), '每条都不该超过单条上限');
});

test('finalize：整段没有分句时不截断，照原样发一条', () => {
  const raw = '嗯嗯我在呢你今天怎么样啊哈哈哈';
  assert.deepEqual(fin(raw), [raw], '没有标点就整条发，一个字都不能砍');
});

test('finalize：认真讨论 / 长聊保留标点，不按逗号重排成短句', () => {
  const long = '先说结论：这事得看你想要什么。你要是图稳，就按原计划走；你要是图快，就得冒点风险。';
  // 尾部句号会被 finalize 统一收掉（真人打字不留句号），这里只关心标点结构没被逗号重排
  const discussion = fin(long, { chat: { discussionMaxChars: 600 }, msg: { discussion: true } });
  assert.equal(discussion.length, 1, '认真讨论一条说完整');
  assert.equal(discussion[0], long.replace(/。$/, ''));
  assert.ok(discussion[0].includes('；') && discussion[0].includes('：'), '原有标点要留着');

  const longChat = Bot.prototype.finalize.call({
    rng: () => 0.5,
    logger: null,
    now: () => new Date(0),
    globalReplyTimes: [],
    config: {
      features: {},
      persona: { name: '测试角色', emojiLevel: '关' },
      chat: { maxBubbles: 2, privateMaxChars: 15, longChat: { maxChars: 300, maxBubbles: 4 } },
    },
    store: { appendMessage() {}, checkpoint() {} },
  }, { action: 'reply', key: 'wechat:u:test', msg: { platform: 'wechat', chatType: 'private', text: '原消息', cleanText: '原消息' } }, long, { longChat: true });
  assert.ok(longChat.join('').includes('：'), '长聊保留原有标点');
});

test('提示词：长度只有一份规则，数值跟着配置走', () => {
  const base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  base.root = path.join(os.tmpdir(), 'whale-bubble-length');
  base.paths = { ...base.paths, root: base.root, dataDir: path.join(base.root, 'data') };
  const cfg = {
    ...base,
    persona: { ...base.persona },
    chat: { ...base.chat, privateMaxChars: 15, groupMaxChars: 10, maxBubbles: 2 },
    features: { ...base.features },
  };
  const msg = { platform: 'wechat', chatType: 'private', senderName: '小海', text: '在吗' };
  const now = new Date(2026, 10, 3, 15, 48, 7);

  const parts = assemblePrompt({ config: cfg, msg, now });
  assert.match(parts.tail, /一次最多发 2 条消息，每条最多约 15 字/, '尾部要写清「几条 × 每条多少字」');
  assert.doesNotMatch(parts.system, /10~30 个字/, 'system 里不能再有第二份长度数字');
  assert.doesNotMatch(parts.prompt, /10~30 个字/, '整份提示词里只留一份长度规则');

  // 改配置，提示词跟着变（不用再改文案）
  const cfg2 = { ...cfg, chat: { ...cfg.chat, privateMaxChars: 30, maxBubbles: 4 } };
  const parts2 = assemblePrompt({ config: cfg2, msg, now });
  assert.match(parts2.tail, /一次最多发 4 条消息，每条最多约 30 字/);
});

test('bubblesFor：长聊放宽，其余读 chat.maxBubbles', () => {
  assert.equal(persona.bubblesFor({ chat: { maxBubbles: 2 } }, {}), 2);
  assert.equal(persona.bubblesFor({ chat: { maxBubbles: 3 } }, {}), 3);
  assert.equal(persona.bubblesFor({ chat: {} }, {}), 2, '没配就默认 2');
  assert.equal(persona.bubblesFor({ chat: { maxBubbles: 2, longChat: { maxBubbles: 4 } } }, { longChat: true }), 4);
});
