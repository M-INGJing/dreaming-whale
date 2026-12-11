'use strict';

/**
 * P1 收尾：新闻/人事引用约束 + 分享实况按视频合并。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { newsHintFor } = require('../src/pipeline/chat');
const biliChat = require('../src/services/bili/chat');
const outbox = require('../src/services/bili/outbox');
const { DEFAULT_CONFIG } = require('../src/infra/config');

function tmpConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p1-'));
  return {
    ...DEFAULT_CONFIG,
    paths: { dataDir: path.join(root, 'data') },
    features: { ...DEFAULT_CONFIG.features, bili: true },
    bili: { ...DEFAULT_CONFIG.bili, share: { enabled: true, minScore: 5, daily: 3, minGapMinutes: 0, silentAfterDays: 0, chats: [] } },
  };
}

test('联网资料里禁止拼人名职务、要求带出处', () => {
  const hint = newsHintFor({ webText: '今日头条热榜：上海市委书记调整' });
  assert.match(hint, /绝对不许拼/);
  assert.match(hint, /带上出处/);
});

test('没搜到资料时不报具体人事', () => {
  const hint = newsHintFor({ webSearchStatus: 'failed' });
  assert.match(hint, /不要报具体人名/);
});

test('同一视频发私聊+群，分享实况只列一行', () => {
  const config = tmpConfig();
  const job = {
    bvid: 'BV1mergeTest',
    title: '同一个视频',
    text: '分享 https://www.bilibili.com/video/BV1mergeTest/',
    target: { chatId: 'wxid_owner', chatType: 'private', name: '主人' },
  };
  outbox.enqueue(config, job);
  outbox.enqueue(config, { ...job, target: { chatId: '123@chatroom', chatType: 'group', name: '群' } });
  for (let i = 0; i < 2; i += 1) {
    const item = outbox.nextPending(config);
    outbox.claim(config, item.id);
    outbox.ack(config, item.id, 'sent', '', new Date());
  }
  const block = biliChat.shareLiveBlock(config, new Date());
  const lines = block.split('\n').filter((line) => line.startsWith('- ') && line.includes('已发出') && !line.includes('只有「已发出」'));
  assert.equal(lines.length, 1, '同一个 bvid 只应有一行');
  assert.match(block, /私聊\+群/);
});
