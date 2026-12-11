'use strict';

/**
 * P0 上下文修复：
 *  - 精确时间（care 主动搭话）
 *  - 分享实况（B 站发没发出去）
 *  - 首集事实（没有上集/第0集）
 *  - 发布后不再说「磨字幕」
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const care = require('../src/services/care');
const story = require('../src/services/story');
const life = require('../src/services/life');
const biliChat = require('../src/services/bili/chat');
const outbox = require('../src/services/bili/outbox');

function tmpConfig(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p0-'));
  const dataDir = path.join(root, 'data');
  return {
    paths: { dataDir },
    features: { bili: true },
    persona: { master: { wxids: ['wxid_owner'], names: ['主人'] } },
    bili: { share: { enabled: true, minScore: 5, daily: 3, minGapMinutes: 0, silentAfterDays: 0, chats: [] } },
    life: { enabled: true, travelEveryWeeks: 3 },
    story: { enabled: true },
    ...extra,
  };
}

test('主动搭话带上精确时间，禁止自己换算钟点', () => {
  const p = care.buildCarePrompt({ name: 'shicm', now: new Date(2026, 11, 11, 21, 38), mode: 'share' });
  assert.match(p.system, /21:38/);
  assert.match(p.system, /别自己换算/);
  assert.match(p.system, /十一点/);
});

test('首集有「首集，没有上集/第0集」；发布后显示已发布', () => {
  const config = tmpConfig();
  const draft = story.advance(config, 1, 'outline', { title: '第1集·AI婚礼司仪', logline: '婚礼司仪翻车' });
  const line = story.blockFor(config);
  assert.match(line, /首集/);
  assert.match(line, /没有上集/);
  assert.ok(draft);
  story.advance(config, 1, 'publish', { views: 3528 });
  const after = story.blockFor(config);
  assert.match(after, /已发布/);
});

test('发布当天日程块改成看数据，不再说磨字幕', () => {
  const config = tmpConfig();
  const now = new Date();
  life.ensureDay(config, now);
  story.advance(config, 1, 'outline', { title: '第1集·AI婚礼司仪' });
  story.advance(config, 1, 'publish', { views: 3528 });
  const block = life.blockFor(config, now);
  assert.match(block, /已经发布/);
  assert.match(block, /看数据/);
  assert.match(block, /别再提精剪/);
  assert.doesNotMatch(block, /正在磨字幕|在磨字幕/);
});

test('分享实况块区分已发出/发送失败', () => {
  const config = tmpConfig();
  outbox.enqueue(config, {
    bvid: 'BV1xx411c7mD',
    title: '测试视频',
    text: '分享 https://www.bilibili.com/video/BV1xx411c7mD/',
    target: { chatId: 'wxid_owner', chatType: 'private', name: '主人' },
  });
  const item = outbox.nextPending(config);
  outbox.claim(config, item.id);
  outbox.ack(config, item.id, 'failed', 'bad_job', new Date());
  const block = biliChat.shareLiveBlock(config, new Date());
  assert.match(block, /发送失败/);
  assert.match(block, /别对对方说「刚发了」/);
});
