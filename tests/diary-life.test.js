'use strict';

/**
 * 日记融合：日程事实置顶、创作进度、self 段真实情绪。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const diary = require('../src/services/bili/diary');
const story = require('../src/services/story');

function tmpConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-diary-'));
  return {
    paths: { dataDir },
    bili: { diary: { enabled: true, maxCharsPerDay: 3000 } },
    story: { enabled: true },
  };
}

test('写日记时带上日程/创作，并要求 self 写真实情绪', async () => {
  const config = tmpConfig();
  story.advance(config, 2, 'voice', { title: '第2集·火锅店', blocked: '配音台词没想好' });
  const calls = [];
  const llm = {
    isMock: false,
    complete: async ({ system, turns }) => {
      calls.push({ system, user: turns[0].content });
      return JSON.stringify({ owner: '今天改稿到很晚，但进度还行。', self: '配音那句台词还没想好，有点烦。' });
    },
  };
  const out = await diary.writeRound({
    config, llm, logger: { warn() {} },
    date: new Date(2026, 11, 5, 23, 0, 0),
    watched: [], chatDigest: '', source: 'chat',
  });
  assert.equal(out.rewritten, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /self 段必须写今天做剧的真实情绪/);
  assert.match(calls[0].user, /她今天（日程事实/);
  assert.match(calls[0].user, /本周剧：第2集/);
  assert.match(calls[0].user, /配音台词没想好/);
  const biliStore = require('../src/infra/biliStore');
  const diaries = biliStore.readDiaries(config);
  assert.match(String(diaries.owner || ''), /改稿到很晚/);
});
