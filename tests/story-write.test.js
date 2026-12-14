'use strict';

/**
 * 主动写故事：跟着当天的日程块触发（写大纲→分镜→画面→配音→精剪→发布→复盘），
 * 每个阶段都真的写稿，而不是只改阶段名；大纲更长、更有钩子。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const story = require('../src/services/story');
const life = require('../src/services/life');

function tmpConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-story-write-'));
  return { paths: { dataDir: path.join(root, 'data') }, story: { enabled: true }, life: { enabled: true } };
}

function inputsFor(config) {
  return { bible: story.ensureBible(config), continuity: [], last: null, bilibili: [], chat: [], news: [], self: {} };
}

const LONG_OUTLINE = [
  '1. 开场：阿鲸抱着打印好的《爆款宠物视频公式》走进宠物主人家，自信宣布只要按她的分镜来，三天涨粉十万；橘猫趴在猫爬架顶端，居高临下地看了她一眼。',
  '2. 翻车：她给橘猫安排「高冷总裁」人设，给金毛安排「忠犬捧场」，结果橘猫跳上键盘按住删除键不放，金毛把道具球拱得满地滚，第一条素材直接报废。',
  '3. 升级：阿鲸连夜重写剧本，把橘猫的每个走位精确到秒，还搬出零食当片酬，结果猫吃完零食扭头就走，只剩她对着空镜头和满地的猫粮发呆。',
  '4. 反转：她赌气把机器一关，橘猫反而自己蹭到镜头前打哈欠，金毛挤过来把脑袋搁在她腿上，一条完全没按剧本拍的画面意外又软又好笑。',
  '5. 收尾：视频数据平平，却有留言说「看完想我家猫了」；阿鲸盯着那条留言看了很久，把工牌上新贴的猫爪贴纸按了又按。',
];

function smartRuntime(config, calls = []) {
  return {
    config,
    logger: { info() {}, warn() {} },
    llm: {
      isMock: false,
      complete: async ({ system }) => {
        const sys = String(system);
        calls.push(sys);
        if (sys.includes('选题策划')) {
          return JSON.stringify({
            title: '第1集·AI宠物视频博主', logline: '阿鲸给猫写剧本，结果被一只橘猫上了一课。',
            theme: '完美算法不如真心实意。', tone: '轻喜剧',
            hook: '阿鲸把爆款公式拍在桌上，橘猫一爪子把纸按住。', twist: '最不按剧本的一条反而最治愈。', ending: '她没撕掉猫爪贴纸。',
          });
        }
        if (sys.includes('分镜脚本')) {
          return JSON.stringify({ storyboard: [
            { no: 1, scene: 1, shot: '中景：宠物主人家客厅', action: '阿鲸抱着剧本进门，橘猫从猫爬架上探头', dialog: '阿鲸：三天涨粉十万。', gag: '猫的死亡凝视', seconds: 6 },
            { no: 2, scene: 2, shot: '近景：键盘特写', action: '橘猫一屁股坐上键盘，删除键被按住', dialog: '阿鲸：别按！那是唯一一条！', gag: '物理删稿', seconds: 5 },
          ] });
        }
        if (sys.includes('画面导演')) {
          return JSON.stringify({ assets: [
            { no: 1, prompt: '中景，阿鲸抱着剧本站在客厅，橘猫趴在猫爬架上俯视，暖色阳光，轻喜剧插画风', negative: '多余手指', style: '暖色 扁平插画' },
          ] });
        }
        if (sys.includes('配音导演')) {
          return JSON.stringify({ voiceover: [
            { no: 1, who: '阿鲸', line: '三天涨粉十万，稳了', tone: '嘴硬' },
            { no: 2, who: '旁白', line: '事实证明，猫不这么想', tone: '憋笑' },
          ], notes: '语速快一点，笑点前留半拍。' });
        }
        if (sys.includes('剪辑师')) {
          return JSON.stringify({ edit: {
            rhythm: '前 5 秒快切，反转处留半秒静默。',
            cuts: [{ at: '00:05', note: '开场先给猫的死亡凝视' }],
            subtitles: ['三天涨粉十万', '猫：不，你不想'],
            bgm: '轻快鼓点 + 结尾钢琴单音',
            hooks: ['AI 给猫写剧本，猫当场删稿'],
          } });
        }
        return JSON.stringify({
          outline: LONG_OUTLINE,
          scenes: [
            { no: 1, beat: '阿鲸抱着剧本进门，橘猫从猫爬架上探头看她', shot: '中景', dialog: '阿鲸：三天涨粉十万。', mood: '自信' },
            { no: 2, beat: '橘猫坐上键盘按住删除键', shot: '近景', dialog: '阿鲸：别按！', mood: '抓狂' },
          ],
          continuity: { callbacks: [], callbacksSet: ['猫爪贴纸'] },
        });
      },
    },
  };
}

test('选题要 hook/twist/ending；大纲要求 5~7 幕、每幕 100~160 字', async () => {
  const config = tmpConfig();
  const calls = [];
  const runtime = smartRuntime(config, calls);
  const inputs = inputsFor(config);
  const idea = await story.idea(runtime, inputs);
  assert.ok(idea.hook && idea.twist && idea.ending);
  const outline = await story.outline(runtime, inputs, idea);
  assert.equal(outline.outline.length, 5);
  assert.ok(outline.outline[0].length > 50, '大纲每幕要写具体，不是一句话');
  const ideaPrompt = calls.find((s) => s.includes('选题策划'));
  assert.match(ideaPrompt, /hook/);
  assert.match(ideaPrompt, /twist/);
  assert.match(ideaPrompt, /ending/);
  const outlinePrompt = calls.find((s) => s.includes('详细大纲'));
  assert.match(outlinePrompt, /5~7 幕/);
  assert.match(outlinePrompt, /100~160 字/);
});

test('tick 按当天日程块写稿：大纲→分镜→画面→配音→精剪→发布→复盘', async () => {
  const config = tmpConfig();
  const calls = [];
  const runtime = smartRuntime(config, calls);
  const inputs = inputsFor(config);

  const mon10 = new Date(2026, 11, 14, 10, 0);
  const r1 = await story.tick(runtime, mon10, { inputs });
  assert.equal(r1.changed, true);
  let ep = story.loadEpisode(config, 1);
  assert.equal(ep.stage, 'outline');
  assert.ok(ep.outline.length >= 5);

  const mon15 = new Date(2026, 11, 14, 15, 30);
  const r2 = await story.tick(runtime, mon15, { inputs });
  assert.equal(r2.changed, true);
  ep = story.loadEpisode(config, 1);
  assert.equal(ep.stage, 'storyboard');
  assert.ok(ep.drafts.storyboard.length >= 2, '下午磨分镜要真的写分镜稿');
  assert.ok(life.eventsToday(config).some((e) => String(e).includes('分镜写好了')));

  // 同一阶段再 tick 不重复写
  const r2b = await story.tick(runtime, new Date(2026, 11, 14, 16, 30), { inputs });
  assert.equal(r2b.changed, false);

  await story.tick(runtime, new Date(2026, 11, 15, 9, 30), { inputs });
  ep = story.loadEpisode(config, 1);
  assert.equal(ep.stage, 'generate');
  assert.ok(ep.drafts.assets.length >= 1, '周二生成日要写画面清单');
  assert.ok(life.eventsToday(config).some((e) => String(e).includes('画面清单写好了')));

  await story.tick(runtime, new Date(2026, 11, 16, 14, 30), { inputs });
  ep = story.loadEpisode(config, 1);
  assert.equal(ep.stage, 'edit');
  assert.ok(ep.drafts.voiceover.length >= 2, '补写配音稿');
  assert.ok(ep.drafts.edit && ep.drafts.edit.rhythm, '写精剪方案');

  await story.tick(runtime, new Date(2026, 11, 18, 14, 30), { inputs });
  ep = story.loadEpisode(config, 1);
  assert.equal(ep.stage, 'publish');
  assert.ok(ep.publishedAt);
  await story.tick(runtime, new Date(2026, 11, 18, 16, 30), { inputs });
  ep = story.loadEpisode(config, 1);
  assert.equal(ep.stage, 'review');
  assert.equal(ep.status, 'done');
});

test('半夜不再偷偷开新集（无日程块时按白天兜底）', async () => {
  const config = tmpConfig();
  const runtime = smartRuntime(config);
  const out = await story.tick(runtime, new Date(2026, 11, 14, 0, 30), { inputs: inputsFor(config) });
  assert.equal(out.changed, false);
  assert.equal(out.reason, 'off_hours');
  assert.equal(story.loadEpisode(config, 1), null);
});

test('blockFor 带上已写的稿件', () => {
  const config = tmpConfig();
  story.advance(config, 2, 'storyboard', {
    title: '第2集·AI宠物视频博主',
    outline: ['1. 一', '2. 二'],
    drafts: { storyboard: [{ no: 1 }], assets: [{ no: 1 }] },
  });
  const line = story.blockFor(config);
  assert.match(line, /稿件：大纲\/分镜\/画面/);
});

test('大纲/分镜归一化：模型返回对象或数组也能用', async () => {
  const config = tmpConfig();
  const reply = JSON.stringify({
    outline: [{ act: 1, scene: '清晨配送站', content: '阿鲸自信出发，结果卡进旋转门，主管默默帮它倒车。' }],
    scenes: [{ no: 1, beat: '卡在旋转门', shot: '全景→中景', dialog: ['阿鲸：已规划最优路径。', '主管：最优路径不包括旋转门。'], mood: '轻快' }],
    continuity: { callbacks: [], callbacksSet: [] },
  });
  const out = await story.outline({ config, llm: { complete: async () => reply } }, inputsFor(config), { title: '第2集' });
  assert.equal(typeof out.outline[0], 'string');
  assert.match(out.outline[0], /第1幕｜清晨配送站/);
  assert.match(out.outline[0], /旋转门/);
  assert.equal(typeof out.scenes[0].dialog, 'string');
  assert.match(out.scenes[0].dialog, /阿鲸/);
});

test('重写当前集时选题按当前集数（不再算成下一集）', async () => {
  const config = tmpConfig();
  story.advance(config, 1, 'outline', { title: '第1集' });
  story.advance(config, 1, 'publish');
  story.advance(config, 1, 'review');
  story.advance(config, 2, 'outline', { title: '第2集' });
  let prompt = '';
  const runtime = { config, llm: { complete: async ({ system, turns }) => { prompt = system + '\n' + ((turns || [])[0] || {}).content; return '{"title":"第2集·AI配送员","logline":"x","theme":"y"}'; } } };
  const out = await story.idea(runtime, inputsFor(config), { no: 2 });
  assert.equal(out.title, '第2集·AI配送员');
  assert.match(prompt, /第 2 集/);
  assert.doesNotMatch(prompt, /第 3 集/);
});
