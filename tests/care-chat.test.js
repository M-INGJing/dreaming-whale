'use strict';

/**
 * 主动搭话内容生成：模式（接话/分享）、泛问候拦截、重复拦截。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const care = require('../src/services/care');
const {
  careForChat, _recentCareTexts, _remember, _resetCareChat,
} = require('../src/services/careChat');

function makeRuntime({ replies = [], isMock = false, recent = [] } = {}) {
  const calls = [];
  return {
    config: { persona: { name: '鲸鲸', ownerName: '主人' } },
    store: { messages: () => recent },
    logger: { warn: () => {} },
    llm: {
      isMock,
      calls,
      complete: async ({ system, turns }) => {
        calls.push({ system, user: turns[0].content });
        const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
        return typeof reply === 'function' ? reply(system, turns) : reply;
      },
    },
  };
}

const realPickMode = care.pickCareMode;

test.beforeEach(() => {
  _resetCareChat();
  care.pickCareMode = realPickMode;
});

test.afterEach(() => {
  care.pickCareMode = realPickMode;
});

test('演示模式（无 Key）用内置台词，并记住避免连说同一句', async () => {
  const runtime = makeRuntime({ isMock: true });
  const a = await careForChat(runtime, 'wxid_x');
  const b = await careForChat(runtime, 'wxid_x');
  assert.equal(a.mock, true);
  assert.ok(a.text.length > 0);
  assert.notEqual(a.text, b.text);
  assert.equal(_recentCareTexts().length, 2);
});

test('接话模式：泛问候会被拦下，换成分享模式重写', async () => {
  care.pickCareMode = () => 'continue';
  const recent = [{ role: 'user', text: '晚上吃了火锅', ts: Date.now() }];
  const runtime = makeRuntime({
    recent,
    replies: ['吃了吗', '今天下楼买咖啡，店员多给了一块饼干'],
  });
  const out = await careForChat(runtime, 'wxid_x');
  assert.equal(runtime.llm.calls.length, 2, '应该重写一次');
  assert.ok(!care.careTextTooGeneric(out.text), '最终不能是泛问候');
  assert.match(out.text, /咖啡/, '应该用重写后的文本');
  assert.match(runtime.llm.calls[1].system, /主动分享/, '第二次应该切到分享模式');
});

test('重复拦截：和最近已生成的搭话太像就换掉', async () => {
  care.pickCareMode = () => 'continue';
  const first = '今天翻了两页书，眼睛有点酸';
  _remember(first);
  const recent = [{ role: 'user', text: '在看书', ts: Date.now() }];
  const runtime = makeRuntime({ recent, replies: [first, first] });
  const out = await careForChat(runtime, 'wxid_x');
  assert.notEqual(out.text, first, '重复的文本不该被采用');
});

test('没有近期对方发言时只能走分享模式', async () => {
  const old = Date.now() - 5 * 3600 * 1000;
  const recent = [{ role: 'user', text: '五个小时前说的话', ts: old }];
  const runtime = makeRuntime({ recent, replies: ['今天把阳台的花搬进来，叶子冻蔫了一点'] });
  const out = await careForChat(runtime, 'wxid_x');
  assert.equal(out.mode, 'share');
  assert.match(runtime.llm.calls[0].system, /主动分享/);
  assert.doesNotMatch(runtime.llm.calls[0].system, /在干啥呢/);
});

test('接话模式的 prompt 带具体细节，不再给「吃了吗」范例', async () => {
  care.pickCareMode = () => 'continue';
  const recent = [{ role: 'user', text: '晚上吃了火锅', ts: Date.now() }];
  const runtime = makeRuntime({ recent, replies: ['火锅辣不辣，别喝汤底'] });
  const out = await careForChat(runtime, 'wxid_x');
  assert.equal(out.mode, 'continue');
  const { system, user } = runtime.llm.calls[0];
  assert.doesNotMatch(system, /吃了吗」/);
  assert.match(system, /具体/);
  assert.match(user, /火锅/);
  assert.match(system, /不要出现这些词/);
});
