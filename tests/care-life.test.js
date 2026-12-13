'use strict';

/**
 * 主动搭话要和她的真实日程一致：
 *  12-12 日程 14:00-17:00 逛展，她 15:47 却说「窝在沙发上晒太阳」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const care = require('../src/services/care');
const careChat = require('../src/services/careChat');
const life = require('../src/services/life');

function tmpConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-care-life-'));
  return {
    paths: { dataDir: path.join(root, 'data') },
    life: { enabled: true, travelEveryWeeks: 3 },
    persona: { name: '鲸鲸', ownerName: 'shicm' },
    chat: {},
  };
}

function fakeRuntime(config, replies) {
  let i = 0;
  return {
    config,
    store: { messages: () => [] },
    logger: { warn() {}, info() {} },
    llm: {
      isMock: false,
      async complete() {
        const text = replies[Math.min(i, replies.length - 1)];
        i += 1;
        return text;
      },
    },
  };
}

test('sceneConflict：在外面不许说窝沙发，在家不许说刚出展馆', () => {
  assert.equal(care.sceneConflict('下午窝在沙发上晒太阳', '市区'), 'indoor_while_out');
  assert.equal(care.sceneConflict('下午窝在沙发上晒太阳', '家'), '');
  assert.equal(care.sceneConflict('刚从展馆出来，天擦黑了', '家'), 'outdoor_while_home');
  assert.equal(care.sceneConflict('刚从展馆出来，天擦黑了', '市区'), '');
});

test('topicKeys：发布/逛展/B站 能识别出来', () => {
  assert.deepEqual(care.topicKeys('第1集刚发出去，3528播放'), ['publish']);
  assert.deepEqual(care.topicKeys('刚从展馆出来'), ['expo']);
  assert.deepEqual(care.topicKeys('刷到一个猫猫视频'), ['bili']);
});

test('主动搭话 prompt 带上日程一致性规则', () => {
  const p = care.buildCarePrompt({
    name: 'shicm', now: new Date(2026, 11, 12, 15, 0), mode: 'share',
    lifeBlock: '【你现在】15:00，和朋友逛展（市区，开心）',
  });
  assert.match(p.system, /主动消息必须和它一致/);
  assert.match(p.system, /不许写/);
});

test('逛展时段说「窝沙发」会被拒，换成「出展馆」才通过', async () => {
  careChat._resetCareChat();
  const config = tmpConfig();
  const now = new Date(2026, 11, 12, 15, 0);
  life.ensureDay(config, now);
  const runtime = fakeRuntime(config, [
    '下午窝在沙发上晒太阳，看楼下小孩堆雪人',
    '刚从展馆出来，手里还拿着刚拍的参考图',
  ]);
  const out = await careChat.careForChat(runtime, 'wxid_x', { now });
  assert.match(out.text, /展馆/);
});

test('在家时段说「刚出展馆」会被拒，换成在家的事才通过', async () => {
  careChat._resetCareChat();
  const config = tmpConfig();
  const now = new Date(2026, 11, 12, 12, 30);
  life.ensureDay(config, now);
  const runtime = fakeRuntime(config, [
    '刚从展馆出来，天都黑了',
    '在家煮了碗面，正吃着呢',
  ]);
  const out = await careChat.careForChat(runtime, 'wxid_x', { now });
  assert.match(out.text, /在家/);
});

test('同一件事已经有过的主题（发布/逛展）不会再发一遍', async () => {
  careChat._resetCareChat();
  careChat._remember('刚从展馆出来，天擦黑了');
  const config = tmpConfig();
  const now = new Date(2026, 11, 12, 18, 40); // 在外面吃饭，允许出门场景
  life.ensureDay(config, now);
  const runtime = fakeRuntime(config, [
    '展馆里那组灯我拍了半天',
    '外面风有点大，刚点完菜',
  ]);
  const out = await careChat.careForChat(runtime, 'wxid_x', { now });
  assert.doesNotMatch(out.text, /展馆/);
});

test('空档时段用下一块的地点：17:26 不能说在家煮点（18:30 在外面吃饭）', async () => {
  careChat._resetCareChat();
  const config = tmpConfig();
  const now = new Date(2026, 11, 12, 17, 26);
  life.ensureDay(config, now);
  const runtime = fakeRuntime(config, [
    '晚上准备随便煮点，今天拍的参考图还没整理完呢',
    '晚上打算出去随便吃点，懒得开火',
  ]);
  const out = await careChat.careForChat(runtime, 'wxid_x', { now });
  assert.doesNotMatch(out.text, /煮点/);
});

test('重启后仍然记得今天说过展馆，不再重复', async () => {
  careChat._resetCareChat();
  const config = tmpConfig();
  const now = new Date(2026, 11, 12, 18, 40);
  life.ensureDay(config, now);
  const file = path.join(config.paths.dataDir, 'care-recent.json');
  fs.mkdirSync(config.paths.dataDir, { recursive: true });
  const today = (() => { const d = new Date(); const p2 = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); })();
  fs.writeFileSync(file, JSON.stringify({ date: today, texts: ['刚从展馆出来，天已经擦黑了'] }), 'utf8');
  const runtime = fakeRuntime(config, [
    '展馆里那组灯我拍了半天',
    '外面风有点大，刚点完菜',
  ]);
  const out = await careChat.careForChat(runtime, 'wxid_x', { now });
  assert.doesNotMatch(out.text, /展馆/);
});
