'use strict';

/**
 * 聊天触发写/改故事 + 聊天里能详细讲剧情。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const story = require('../src/services/story');
const life = require('../src/services/life');
const { Bot } = require('../src/pipeline/chat');

function tmpConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-story-chat-'));
  return { paths: { dataDir: path.join(root, 'data') }, story: { enabled: true }, life: { enabled: true } };
}

function seedEpisode(config) {
  return story.advance(config, 2, 'outline', {
    title: '第2集·AI小卖部店员',
    theme: '规则是死的，人是活的。',
    logline: '阿鲸去小卖部打工，被小学生赊账套路。',
    outline: ['1. 阿鲸上岗，算法没有赊账选项。', '2. 小学生用糖抵账，阿鲸算不清人情。'],
    scenes: [
      { no: 1, beat: '阿鲸穿围裙站在收银台前', shot: '中景', dialog: '阿鲸：本店不支持赊账！', mood: '轻快' },
      { no: 2, beat: '小学生掏出欠条模板', shot: '近景', dialog: '小学生：我明天还你！', mood: '好笑' },
    ],
  });
}

function runtimeWith(config, reply) {
  return { config, logger: { info() {}, warn() {} }, llm: { isMock: false, complete: async () => reply } };
}

test('意图识别：改剧情 / 继续写 / 写一集 / 纯问 / 普通聊天', () => {
  const revise = story.detectChatIntent('把结局改成阿鲸升职了');
  assert.equal(revise && revise.kind, 'revise');
  assert.equal(story.detectChatIntent('加个新角色吧')?.kind, 'revise');
  assert.equal(story.detectChatIntent('把第2集的结尾换成她没转正')?.kind, 'revise');

  const cont = story.detectChatIntent('继续写分镜');
  assert.equal(cont && cont.kind, 'continue');
  assert.equal(cont.stage, 'storyboard');
  assert.equal(story.detectChatIntent('帮我写配音稿')?.stage, 'voice');

  assert.equal(story.detectChatIntent('写下一集')?.kind, 'write');
  assert.equal(story.detectChatIntent('写一集')?.kind, 'write');

  assert.equal(story.detectChatIntent('第2集讲什么'), null);
  assert.equal(story.detectChatIntent('把饭改成面'), null);
  assert.equal(story.detectChatIntent('今天吃什么'), null);
  assert.equal(story.detectChatIntent('这个故事真好笑'), null);

  // 问句不能误触发写/改
  assert.equal(story.detectChatIntent('第2集结局现在改成什么了'), null);
  assert.equal(story.detectChatIntent('分镜写了吗'), null);
  assert.equal(story.detectChatIntent('第2集什么时候写完？'), null);
  // 请求式问句仍算改
  assert.equal(story.detectChatIntent('能不能把结局改成她升职了？')?.kind, 'revise');
});

test('chatBlock：能讲出大纲、分镜、台词和已写稿件', () => {
  const config = tmpConfig();
  seedEpisode(config);
  const block = story.chatBlock(config);
  assert.match(block, /详细剧情/);
  assert.match(block, /AI小卖部店员/);
  assert.match(block, /大纲：/);
  assert.match(block, /算法没有赊账选项/);
  assert.match(block, /分镜（2 场）/);
  assert.match(block, /本店不支持赊账/);
  assert.match(block, /已有稿件：大纲/);
});

test('改剧情：按聊天要求整段替换大纲/分镜，清掉旧稿件并留档', async () => {
  const config = tmpConfig();
  seedEpisode(config);
  story.advance(config, 2, 'storyboard', { drafts: { storyboard: [{ no: 1 }] } });
  const reply = JSON.stringify({
    title: '第2集·AI小卖部店员：赊账风波',
    logline: '阿鲸去小卖部打工，最后自己掏钱垫了辣条。',
    theme: '算不清的账才最暖。',
    outline: ['1. 阿鲸上岗，算法没有赊账选项。', '2. 小女孩钱不够买礼物，阿鲸偷偷垫钱。', '3. 小学生把最佳店员贴纸贴在她工牌上。'],
    scenes: [{ no: 1, beat: '阿鲸偷偷把辣条塞给小女孩', shot: '近景', dialog: ['阿鲸：记我账上。'], mood: '暖' }],
    changeNote: '把结尾改成阿鲸自己垫钱，加了小女孩礼物这条线。',
  });
  const out = await story.revise(runtimeWith(config, reply), '把结局改成阿鲸自己垫钱，加个小女孩');
  assert.equal(out.ok, true);
  assert.match(out.changeNote, /垫钱/);
  const ep = story.loadEpisode(config, 2);
  assert.match(ep.title, /赊账风波/);
  assert.equal(ep.outline.length, 3);
  assert.match(ep.scenes[0].dialog, /记我账上/);
  assert.deepEqual(ep.drafts, {}, '剧情改了大纲，旧分镜稿要清掉重写');
  assert.ok(life.eventsToday(config).some((e) => String(e).includes('第2集剧情改了')));
});

test('继续写：说「继续写分镜」就真的写分镜稿并推到分镜阶段', async () => {
  const config = tmpConfig();
  seedEpisode(config);
  const reply = JSON.stringify({ storyboard: [
    { no: 1, scene: 1, shot: '中景', action: '阿鲸穿围裙', dialog: '本店不支持赊账', gag: '嘴硬', seconds: 5 },
    { no: 2, scene: 2, shot: '近景', action: '小学生掏欠条', dialog: '我明天还你', gag: '反将一军', seconds: 6 },
  ] });
  const out = await story.writeNext(runtimeWith(config, reply), 'storyboard');
  assert.equal(out.ok, true);
  const ep = story.loadEpisode(config, 2);
  assert.equal(ep.stage, 'storyboard');
  assert.equal(ep.drafts.storyboard.length, 2);
  assert.ok(life.eventsToday(config).some((e) => String(e).includes('分镜写好了：2 个镜头')));
});

test('写一集：当前集没做完就接着写，做完了才开新集', async () => {
  const config = tmpConfig();
  seedEpisode(config);
  const reply = JSON.stringify({ storyboard: [{ no: 1, scene: 1, shot: '中景', action: 'x', dialog: 'y', gag: 'z', seconds: 5 }] });
  const rt = runtimeWith(config, reply);
  const a = await story.writeNewOrNext(rt, 0);
  assert.equal(a.continued, true);
  assert.equal(a.episode.no, 2);

  story.advance(config, 2, 'publish');
  story.advance(config, 2, 'review');
  const ideaReply = JSON.stringify({ title: '第3集·AI配送员', logline: 'x', theme: 'y', hook: 'h', twist: 't', ending: 'e' });
  const outlineReply = JSON.stringify({ outline: ['1. 一', '2. 二'], scenes: [{ no: 1, beat: 'b', shot: 's', dialog: 'd', mood: 'm' }], continuity: { callbacks: [], callbacksSet: [] } });
  const rt2 = {
    config,
    llm: { isMock: false, complete: async ({ system }) => (String(system).includes('选题策划') ? ideaReply : outlineReply) },
  };
  const b = await story.writeNewOrNext(rt2, 0);
  assert.equal(b.continued, false);
  assert.equal(b.episode.no, 3);
});

test('handleStoryRequest：私聊触发，群聊不触发，普通聊天返回空', async () => {
  const config = tmpConfig();
  seedEpisode(config);
  const storyboard = JSON.stringify({ storyboard: [{ no: 1, scene: 1, shot: '中景', action: 'a', dialog: 'b', gag: 'c', seconds: 5 }] });
  const bot = { config, logger: { info() {}, warn() {} }, llm: { isMock: false, complete: async () => storyboard } };
  const note = await Bot.prototype.handleStoryRequest.call(bot, { chatType: 'private', text: '继续写分镜' });
  assert.match(note, /第2集已推进到分镜/);
  const groupNote = await Bot.prototype.handleStoryRequest.call(bot, { chatType: 'group', text: '继续写分镜' });
  assert.equal(groupNote, '');
  const plain = await Bot.prototype.handleStoryRequest.call(bot, { chatType: 'private', text: '今天吃什么' });
  assert.equal(plain, '');
});
