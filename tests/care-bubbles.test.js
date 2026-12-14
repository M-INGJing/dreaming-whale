'use strict';

/**
 * 主动搭话：长句拆成多条短气泡，不截断；鼓励短句更像真人。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const care = require('../src/services/care');
const careChat = require('../src/services/careChat');

const LONG = '坐书桌前把第二集分镜表又捋了一遍，橘猫跳上键盘那格我反复看了好几遍，越看越觉得它特别有意思。';

test('长句按标点拆成多条，不截断', () => {
  const out = care.cleanCareBubbles(LONG);
  assert.equal(out.truncated, false);
  assert.ok(out.bubbles.length >= 2, '应该拆成多条');
  assert.ok(out.text.includes('特别有意思'), '结尾不能丢');
  assert.equal(out.bubbles.join('').includes('切'), false);
  for (const b of out.bubbles) assert.ok(b.length <= 24, '每条约 20 字：' + b);
  assert.ok(out.bubbles.every((b) => !/[。！!；;，,]$/.test(b) || /？$/.test(b)));
});

test('短句保持一条', () => {
  const out = care.cleanCareBubbles('今天有点累，想跟你说句话。');
  assert.equal(out.bubbles.length, 1);
  assert.equal(out.bubbles[0], '今天有点累，想跟你说句话');
});

test('多行输出按行拆，问号保留', () => {
  const out = care.cleanCareBubbles('你今晚吃的啥？\n我一个人随便煮了点');
  assert.deepEqual(out.bubbles, ['你今晚吃的啥？', '我一个人随便煮了点']);
});

test('超过 3 条时合并尾部，不丢内容', () => {
  const out = care.cleanCareBubbles('第一句很长很长很长，第二句也很长很长很长，第三句同样很长很长，第四句还要继续说下去。');
  assert.ok(out.bubbles.length <= 3);
  assert.ok(out.text.includes('第四句'));
});

test('主动搭话提示词鼓励短句、可多行', () => {
  const p = care.buildCarePrompt({ name: 'shicm', now: new Date(), mode: 'share' });
  assert.match(p.system, /1~3 句短话/);
  assert.match(p.system, /宁短勿长/);
  assert.match(p.system, /每句一行/);
});

test('careForChat：长回复拆气泡返回，不再切在 40 字', async () => {
  careChat._resetCareChat();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-care-bub-'));
  const config = {
    paths: { dataDir: path.join(root, 'data') },
    life: { enabled: true, travelEveryWeeks: 3 },
    persona: { name: '鲸鲸', ownerName: 'shicm' },
    chat: {},
  };
  const runtime = {
    config,
    store: { messages: () => [] },
    logger: { warn() {}, info() {} },
    llm: { isMock: false, complete: async () => LONG },
  };
  const out = await careChat.careForChat(runtime, 'wxid_x', { now: new Date(2026, 11, 14, 16, 10) });
  assert.ok(out.bubbles.length >= 2, '应该拆成多条气泡');
  assert.ok(out.text.includes('特别有意思'), '内容要完整');
  assert.equal(out.truncated, false);
});
