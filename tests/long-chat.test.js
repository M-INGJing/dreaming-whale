'use strict';

/**
 * 长聊模式：明确想多聊 / 连着聊 → 放宽字数与气泡数。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { detectLongChat } = require('../src/pipeline/chat');
const persona = require('../src/persona');
const { DEFAULT_CONFIG } = require('../src/infra/config');

const NOW = new Date(2026, 11, 5, 21, 0, 0).getTime();

function cfg(extra = {}) {
  return {
    chat: {
      privateMaxChars: 100,
      groupMaxChars: 70,
      maxBubbles: 2,
      longChat: { enabled: true, minutes: 10, minUserMsgs: 3, maxChars: 300, maxBubbles: 4, explicitTrigger: true, ...extra },
    },
  };
}

function userAt(minutesAgo) {
  return { role: 'user', text: '在吗', ts: NOW - minutesAgo * 60000 };
}

test('明确说想多聊就进入长聊', () => {
  assert.equal(detectLongChat(cfg(), '陪我聊会儿吧', [], NOW), true);
  assert.equal(detectLongChat(cfg(), '今天好累，想聊聊', [], NOW), true);
  assert.equal(detectLongChat(cfg(), '在吗', [], NOW), false);
});

test('10 分钟内连发 3 条也进入长聊', () => {
  const history = [userAt(9), userAt(5), userAt(2)];
  assert.equal(detectLongChat(cfg(), '嗯', history, NOW), true);
  assert.equal(detectLongChat(cfg(), '嗯', history.slice(0, 2), NOW), false, '只有 2 条不算');
});

test('久以前的发言不算长聊', () => {
  const history = [userAt(30), userAt(25), userAt(20)];
  assert.equal(detectLongChat(cfg(), '嗯', history, NOW), false);
});

test('可以关掉长聊', () => {
  assert.equal(detectLongChat(cfg({ enabled: false }), '陪我聊会儿', [], NOW), false);
});

test('长聊时字数上限放宽到 300，普通还是 100', () => {
  assert.equal(persona.maxCharsFor(cfg(), { chatType: 'private', longChat: true }), 300);
  assert.equal(persona.maxCharsFor(cfg(), { chatType: 'private', longChat: false }), 100);
  assert.equal(persona.maxCharsFor(cfg(), { chatType: 'group', longChat: true }), 300);
});

test('默认配置里长聊是开着的，气泡 4 条', () => {
  assert.equal(DEFAULT_CONFIG.chat.longChat.enabled, true);
  assert.equal(DEFAULT_CONFIG.chat.longChat.maxBubbles, 4);
  assert.equal(DEFAULT_CONFIG.chat.longChat.maxChars, 300);
});
