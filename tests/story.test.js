'use strict';

/**
 * 《AI打工实录》：bible / 单集档案 / 阶段推进 / 发布存档 / 提示词。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const story = require('../src/services/story');

function tmpConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-story-'));
  return { paths: { dataDir }, story: { enabled: true } };
}

function fakeRuntime(config, reply) {
  return {
    config,
    llm: {
      isMock: false,
      complete: async () => reply,
    },
  };
}

test('没有 bible 时给种子并按项目定调', () => {
  const config = tmpConfig();
  const bible = story.ensureBible(config);
  assert.equal(bible.title, 'AI打工实录');
  assert.equal(bible.tone, '轻喜剧 / 治愈 / 不要太负面');
  assert.match(bible.characters.map((c) => c.name).join(','), /阿鲸/);
  assert.ok(bible.toneRules.length >= 3);
  assert.ok(fs.existsSync(story.biblePath(config)));
});

test('idea：模型 JSON 能解析，坏输出走兜底', async () => {
  const config = tmpConfig();
  const inputs = { bible: story.ensureBible(config), continuity: [], last: null, bilibili: [], chat: [], news: [], self: {} };
  const good = await story.idea(fakeRuntime(config, '```json\n{"title":"第1集·去便利店打工","logline":"阿鲸卖关东煮","theme":"被认出来也不错"}\n```'), inputs);
  assert.equal(good.title, '第1集·去便利店打工');
  const bad = await story.idea(fakeRuntime(config, '对不起我不会'), inputs);
  assert.match(bad.title, /第1集/);
  assert.ok(bad.logline.length > 0);
});

test('outline：产出大纲/分镜/伏笔', async () => {
  const config = tmpConfig();
  const inputs = { bible: story.ensureBible(config), continuity: ['第1集：卖关东煮'], last: null, bilibili: [], chat: [], news: [], self: {} };
  const reply = JSON.stringify({
    outline: ['1. 应聘', '2. 翻车', '3. 圆场'],
    scenes: [{ no: 1, beat: '门口念招聘', shot: '近景', dialog: '招人？', mood: '好笑' }],
    continuity: { callbacks: ['第1集说过关东煮'], callbacksSet: ['工牌贴纸→第3集'] },
  });
  const out = await story.outline(fakeRuntime(config, reply), inputs, { title: '第2集' });
  assert.equal(out.outline.length, 3);
  assert.equal(out.scenes[0].beat, '门口念招聘');
  assert.deepEqual(out.continuity.callbacksSet, ['工牌贴纸→第3集']);
});

test('advance：逐阶段推进，发布只存档并写前情', () => {
  const config = tmpConfig();
  let ep = story.advance(config, 1, 'outline', {
    title: '第1集·便利店', logline: '阿鲸卖关东煮', theme: '被认出来也不错',
    outline: ['1. 应聘'], scenes: [{ no: 1, beat: '门口' }],
  });
  assert.equal(ep.stage, 'outline');
  assert.equal(ep.progress > 0, true);
  ep = story.advance(config, 1, 'publish', { mood: '紧张' });
  assert.ok(ep.publishedAt);
  assert.ok(ep.views > 0);
  assert.match(story.readContinuity(config, 3).join('\n'), /第1集/);
  ep = story.advance(config, 1, 'review', { retro: '这次流程顺多了' });
  assert.equal(ep.status, 'done');
  assert.equal(ep.retro, '这次流程顺多了');
  assert.equal(story.loadEpisode(config, 1).retro, '这次流程顺多了');
});

test('blockFor：给聊天用的本周剧状态', () => {
  const config = tmpConfig();
  assert.equal(story.blockFor(config), '');
  story.advance(config, 2, 'storyboard', { title: '第2集·火锅店', blocked: '配音台词没想好' });
  const line = story.blockFor(config);
  assert.match(line, /第2集/);
  assert.match(line, /分镜/);
  assert.match(line, /配音台词没想好/);
});

test('nextEpisodeNo：发布完的集数往后排', () => {
  const config = tmpConfig();
  assert.equal(story.nextEpisodeNo(config), 1);
  story.advance(config, 1, 'outline', { title: '第1集' });
  story.advance(config, 1, 'publish');
  story.advance(config, 1, 'review');
  assert.equal(story.nextEpisodeNo(config), 2);
});

test('advance 把关键节点写进当天生活事件', () => {
  const config = tmpConfig();
  story.advance(config, 3, 'outline', { title: '第3集·便利店' });
  const life = require('../src/services/life');
  const events = life.eventsToday(config);
  assert.ok(events.some((e) => e.includes('第3集大纲定了')), '大纲节点要留档');
  story.advance(config, 3, 'publish');
  story.advance(config, 3, 'review', { retro: '这次顺多了' });
  const after = life.eventsToday(config);
  assert.ok(after.some((e) => e.includes('发布了第3集')), '发布要留档');
  assert.ok(after.some((e) => e.includes('复盘')), '复盘要留档');
});

test('tick：周一到周五把一集从大纲推到复盘', async () => {
  const config = tmpConfig();
  const ideaReply = '```json\n{"title":"第1集·便利店","logline":"阿鲸卖关东煮","theme":"被认出来也不错"}\n```';
  const outlineReply = JSON.stringify({
    outline: ['1. 应聘', '2. 翻车', '3. 圆场'],
    scenes: [{ no: 1, beat: '门口', shot: '近景', dialog: '招人？', mood: '好笑' }],
    continuity: { callbacks: [], callbacksSet: ['工牌贴纸'] },
  });
  const runtime = {
    config,
    llm: {
      isMock: false,
      complete: async ({ system }) => {
        const sys = String(system);
        if (sys.includes('选题策划')) return ideaReply;
        if (sys.includes('分镜脚本')) return JSON.stringify({ storyboard: [{ no: 1, scene: 1, shot: '中景', action: '阿鲸站在门口', dialog: '招人？', gag: '反差', seconds: 5 }] });
        if (sys.includes('画面导演')) return JSON.stringify({ assets: [{ no: 1, prompt: '中景：阿鲸站在门口', negative: '', style: '暖色' }] });
        if (sys.includes('配音导演')) return JSON.stringify({ voiceover: [{ no: 1, who: '阿鲸', line: '招人？', tone: '嘴硬' }], notes: '快' });
        if (sys.includes('剪辑师')) return JSON.stringify({ edit: { rhythm: '快', cuts: [], subtitles: ['招人？'], bgm: '轻快', hooks: ['翻车'] } });
        return outlineReply;
      },
    },
  };
  const inputs = { bible: story.ensureBible(config), continuity: [], last: null, bilibili: [], chat: [], news: [], self: {} };
  const days = [
    new Date(2026, 11, 7, 10, 0),  // 周一上午：写大纲
    new Date(2026, 11, 8, 10, 0),  // 周二上午：生成（顺带补分镜）
    new Date(2026, 11, 9, 15, 0),  // 周三下午：精剪（顺带补配音）
    new Date(2026, 11, 10, 10, 0), // 周四上午：配音
    new Date(2026, 11, 11, 15, 0), // 周五下午：发布
    new Date(2026, 11, 11, 17, 0), // 周五傍晚：复盘
  ];
  const out1 = await story.tick(runtime, days[0], { inputs });
  assert.equal(out1.changed, true);
  assert.equal(story.loadEpisode(config, 1).stage, 'outline');
  for (const d of days.slice(1)) await story.tick(runtime, d, { inputs });
  const ep = story.loadEpisode(config, 1);
  assert.equal(ep.stage, 'review');
  assert.ok(ep.publishedAt, '周五要发布存档');
  assert.equal(ep.status, 'done');
  assert.match(story.readContinuity(config, 3).join('\n'), /第1集/);
});

test('发布数据有趋势：点赞/评论低于播放，复盘带上播放量', () => {
  const config = tmpConfig();
  story.advance(config, 1, 'outline', { title: '第1集·便利店' });
  let ep = story.advance(config, 1, 'publish');
  assert.ok(ep.views >= 300);
  assert.ok(ep.likes >= 0 && ep.likes < ep.views);
  assert.ok(ep.comments <= ep.likes);
  ep = story.advance(config, 1, 'review');
  assert.match(ep.retro, /播放/);
});

test('上集卡点会进入这集的创作输入', () => {
  const config = tmpConfig();
  const text = story.inputsText({
    bible: story.ensureBible(config),
    continuity: [],
    last: { no: 6, title: '第6集·送外卖', theme: '迷路', blocked: '配音台词没想好', mood: '有点烦', retro: '数据一般' },
    bilibili: [], chat: [], news: [], self: {},
  });
  assert.match(text, /配音台词没想好/);
  assert.match(text, /剧情梗/);
  assert.match(text, /有点烦/);
});

test('卡点会记情绪并写进生活事件', () => {
  const config = tmpConfig();
  const ep = story.advance(config, 5, 'voice', { title: '第5集', blocked: '配音台词没想好' });
  assert.equal(ep.blocked, '配音台词没想好');
  assert.equal(ep.mood, '有点烦');
  const line = story.blockFor(config);
  assert.match(line, /卡在：配音台词没想好/);
  const life = require('../src/services/life');
  assert.ok(life.eventsToday(config).some((e) => e.includes('第5集卡住了')));
});

test('发布日三段情绪：紧张→空落落→看数据', () => {
  const config = tmpConfig();
  story.advance(config, 1, 'outline', { title: '第1集·便利店' });
  let ep = story.advance(config, 1, 'edit');
  assert.equal(ep.mood, '又紧张又期待');
  ep = story.advance(config, 1, 'publish');
  assert.match(ep.mood, /发布完/);
  ep = story.advance(config, 1, 'review');
  assert.match(ep.mood, /(开心|失望|松了口气)/);
  const life = require('../src/services/life');
  const events = life.eventsToday(config).join('\n');
  assert.match(events, /精剪对字幕/);
  assert.match(events, /发布了第1集/);
  assert.match(events, /复盘/);
});
