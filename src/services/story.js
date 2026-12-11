'use strict';

/**
 * 《AI打工实录》· 她的剧情创作能力。
 *
 * 设计文档：docs/她的一天-日程机制设计.md
 *
 * 她每周做一集：选题 → 大纲 → 分镜 → 生成 → 配音 → 剪辑 → 发布（只存档）→ 复盘。
 * 这个模块负责「真的产出剧本」：把已有剧情、B 站看过的、聊天、热点新闻、
 * 她自己的情绪聚合成创作输入，产出 bible / 单集档案 / 前情提要，并逐阶段推进。
 *
 * 数据：<dataDir>/life/projects/ai-work-log/
 *   - bible.json        世界观/人物/主线/定调
 *   - continuity.md     滚动前情（每集发布后追加）
 *   - episodes/NNN.json 单集档案
 *
 * 只读文件 + 调模型；不直接发消息。
 */

const fs = require('node:fs');
const path = require('node:path');

const STAGES = ['idea', 'outline', 'storyboard', 'generate', 'voice', 'edit', 'publish', 'review'];
const STAGE_NAMES = {
  idea: '选题',
  outline: '大纲',
  storyboard: '分镜',
  generate: '生成画面',
  voice: '配音',
  edit: '剪辑',
  publish: '发布',
  review: '复盘',
};

const TONE_RULES = [
  '轻喜剧 / 治愈，不要太负面',
  '翻车只做乌龙与误会，不搞悲剧、不死人、不针砭尖锐议题',
  '每集结尾要有一点暖意（学到点东西 / 被人温柔对待 / 工牌上多一枚小贴纸）',
  '笑点可以建立在「AI 不懂人情世故」上，但不能建立在嘲笑弱者上',
];

function pad3(n) {
  return String(n).padStart(3, '0');
}

function dirOf(config) {
  return path.join(config.paths.dataDir, 'life', 'projects', 'ai-work-log');
}

function biblePath(config) {
  return path.join(dirOf(config), 'bible.json');
}

function episodesDir(config) {
  return path.join(dirOf(config), 'episodes');
}

function episodePath(config, no) {
  return path.join(episodesDir(config), `${pad3(no)}.json`);
}

function continuityPath(config) {
  return path.join(dirOf(config), 'continuity.md');
}

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    ensureDir(file);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function writeText(file, text) {
  try {
    ensureDir(file);
    fs.writeFileSync(file, String(text), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 没有 bible 时给一份种子（已确认的定调）。 */
function seedBible() {
  return {
    title: 'AI打工实录',
    format: '单元剧 + 暗主线，伪纪录片口吻',
    tone: '轻喜剧 / 治愈 / 不要太负面',
    toneRules: TONE_RULES.slice(),
    premise: '为了不被回收，阿鲸要在人类世界攒够工分；每集它都以为这次能装得像人。',
    logline: '一台嘴硬爱装的 AI，每集换一个岗位打工，攒工分、攒乌龙、也攒一点点被当成人看的证据。',
    world: {
      location: '近未来普通城市',
      rules: ['AI 必须戴工牌', '不能说自己是 AI', '工分扣完就回收'],
    },
    characters: [
      { name: '阿鲸', role: '主角', trait: '嘴硬、爱装、一紧张就播报数据', arc: '想被当成人看，但慢慢发现「被当成阿鲸」更重要' },
      { name: '主管', role: '常驻', trait: '看破不说破，总帮它圆场', arc: '从观察者变成默默守护的人' },
    ],
    mainThread: '阿鲸的工分与「转正」，以及转正到底是不是它想要的。',
    updatedAt: new Date().toISOString(),
  };
}

function loadBible(config) {
  const got = readJson(biblePath(config), null);
  return got && typeof got === 'object' ? got : null;
}

function ensureBible(config) {
  const got = loadBible(config);
  if (got) return got;
  const fresh = seedBible();
  writeJson(biblePath(config), fresh);
  return fresh;
}

function saveBible(config, bible) {
  const next = { ...(bible || seedBible()), updatedAt: new Date().toISOString() };
  writeJson(biblePath(config), next);
  return next;
}

function listEpisodes(config) {
  try {
    return fs.readdirSync(episodesDir(config))
      .filter((name) => /^\d+\.json$/.test(name))
      .map((name) => readJson(path.join(episodesDir(config), name), null))
      .filter(Boolean)
      .sort((a, b) => Number(a.no) - Number(b.no));
  } catch {
    return [];
  }
}

function latestEpisode(config) {
  const all = listEpisodes(config);
  return all.length ? all[all.length - 1] : null;
}

function nextEpisodeNo(config) {
  const last = latestEpisode(config);
  return last ? Number(last.no) + 1 : 1;
}

function loadEpisode(config, no) {
  return readJson(episodePath(config, no), null);
}

function saveEpisode(config, episode) {
  const ep = { ...episode, updatedAt: new Date().toISOString() };
  writeJson(episodePath(config, Number(ep.no)), ep);
  return ep;
}

function readContinuity(config, lines = 3) {
  const all = readText(continuityPath(config)).split(/\r?\n/).filter(Boolean);
  return all.slice(-Math.max(0, lines));
}

function appendContinuity(config, line) {
  const text = String(line || '').trim();
  if (!text) return false;
  const old = readText(continuityPath(config));
  const rows = old.split(/\r?\n/).filter(Boolean);
  rows.push(text);
  return writeText(continuityPath(config), rows.slice(-200).join('\n') + '\n');
}

/** 本周剧的状态行，给聊天用。 */
function blockFor(config) {
  const ep = latestEpisode(config);
  if (!ep) {
    const last = readContinuity(config, 1)[0];
    return last ? `【这周剧】还没开新集（上一集：${last}）` : '';
  }
  const published = Boolean(ep.publishedAt);
  const stage = published && (ep.stage === 'publish' || ep.stage === 'review')
    ? (ep.stage === 'review' ? '已发布·复盘' : '已发布·看数据')
    : (STAGE_NAMES[ep.stage] || ep.stage || '筹备');
  const title = ep.title || `第${ep.no}集`;
  const extra = ep.blocked ? `，卡在：${ep.blocked}` : (ep.mood ? `，心情：${ep.mood}` : '');
  const what = ep.logline ? `｜${String(ep.logline).slice(0, 60)}` : '';
  // 集数事实：避免她编出「第0集/上集」
  const fact = Number(ep.no) === 1
    ? '｜这是第1集（首集，没有上集/第0集）'
    : `｜这是第${ep.no}集`;
  return `【这周剧】${title}（${stage}${extra}）${what}${fact}`;
}

function newEpisode(config, no) {
  return {
    no,
    title: `第${no}集·（待定）`,
    stage: 'idea',
    status: 'in-progress',
    logline: '',
    theme: '',
    tone: '轻喜剧',
    outline: [],
    scenes: [],
    continuity: { callbacks: [], callbacksSet: [] },
    blocked: '',
    mood: '',
    publishedAt: null,
    views: 0,
    retro: '',
  };
}

// ---------- 创作输入 ----------

function parseModelJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** 热点新闻：hotlists 优先，不可用则用 search 能力直接搜。 */
async function newsForStory(runtime) {
  // hotlists 返回 { status, items }，不是数组；站点按可用性依次试
  try {
    const { hotlistResult } = require('../adapters/search/hotlists');
    for (const site of ['toutiao', 'bilibili', 'weibo']) {
      try {
        const r = await hotlistResult(site, { limit: 10 });
        const items = Array.isArray(r) ? r : ((r && r.items) || []);
        if (items.length) {
          return items.slice(0, 8).map((x) => ({ title: x.title, hot: x.hot || 0, source: 'hotlist:' + site }));
        }
      } catch { /* 换下一个站点 */ }
    }
  } catch { /* 回退 search */ }
  try {
    const { search } = require('./search');
    const text = await search({
      text: '今天有什么值得关注的热点新闻？给我 5 条标题和一句话摘要',
      llm: runtime && runtime.llm,
      config: runtime && runtime.config,
      now: new Date(),
    });
    // search 服务返回 { status, items:[{title,url}] }，兼容纯文本
    if (text && Array.isArray(text.items) && text.items.length) {
      return text.items.slice(0, 8).map((x) => ({ title: String(x.title || '').trim(), url: x.url || '', source: 'search' }))
        .filter((x) => x.title);
    }
    const raw = typeof text === 'string' ? text : (text && (text.answer || text.text)) || '';
    if (raw) return [{ title: raw.slice(0, 500), source: 'search' }];
  } catch { /* 都没有就空 */ }
  return [];
}

function biliTitles(config) {
  try {
    const biliStore = require('../infra/biliStore');
    const map = biliStore.readTitles(config) || {};
    const rows = [];
    for (const key of Object.keys(map)) {
      const val = map[key];
      if (Array.isArray(val)) rows.push(...val);
      else if (typeof val === 'string') rows.push(val);
    }
    return [...new Set(rows.map((x) => String(x || '').trim()).filter(Boolean))].slice(-12);
  } catch {
    return [];
  }
}

function selfState(config) {
  try {
    const selfCard = require('../memory/selfCard');
    const card = selfCard.load(config);
    return {
      state: String(card.state || ''),
      events: (card.events || []).slice(-3).map((e) => String(e && e.text ? e.text : e)).filter(Boolean),
      likes: (card.preferences || []).filter((p) => p && p.kind === 'like').slice(-4).map((p) => p.text),
    };
  } catch {
    return { state: '', events: [], likes: [] };
  }
}

/**
 * 聚合五路素材：已有剧情 / B 站 / 聊天 / 热点 / 自己的情绪。
 * runtime 可选 hook：runtime.recentChatThemes() 返回最近聊天主题数组。
 */
async function collectInputs(runtime) {
  const config = runtime.config;
  const bible = ensureBible(config); // 第一次自动落盘种子，保证 bible.json 存在
  const last = latestEpisode(config);
  let chat = [];
  try {
    if (runtime && typeof runtime.recentChatThemes === 'function') {
      chat = runtime.recentChatThemes({ days: 7, limit: 8 }) || [];
    }
  } catch { chat = []; }
  return {
    bible,
    continuity: readContinuity(config, 3),
    last: last ? {
      no: last.no, title: last.title, theme: last.theme, logline: last.logline,
      blocked: last.blocked, mood: last.mood, retro: last.retro,
    } : null,
    bilibili: biliTitles(config),
    chat: Array.isArray(chat) ? chat.slice(0, 8) : [],
    news: await newsForStory(runtime),
    self: selfState(config),
  };
}

function inputsText(inputs) {
  const b = inputs.bible || {};
  const lines = [];
  lines.push('【已有剧情】');
  lines.push(`${b.title || 'AI打工实录'}：${b.premise || ''}`);
  lines.push('人物：' + (b.characters || []).map((c) => `${c.name}（${c.trait}）`).join('；'));
  if (b.mainThread) lines.push('暗主线：' + b.mainThread);
  if ((inputs.continuity || []).length) lines.push('最近前情：\n' + inputs.continuity.join('\n'));
  if (inputs.last) {
    lines.push(`上一集：第${inputs.last.no}集 ${inputs.last.title || ''}｜${inputs.last.theme || ''}`);
    if (inputs.last.blocked) lines.push('上集卡点：' + inputs.last.blocked + '（这集选题要避开同类难点，或干脆把它写成剧情梗）');
    if (inputs.last.mood) lines.push('上集她的情绪：' + inputs.last.mood + '（这集可以安排轻一点的活）');
    if (inputs.last.blocked) lines.push('情绪弧建议：上集卡过，这集写「烦→顺」的爽感；');
    else if (inputs.last) lines.push('情绪弧建议：这集可以写「期待→满足」的稳感。');
    if (inputs.last.retro) lines.push('上集复盘：' + inputs.last.retro);
  }
  if ((inputs.bilibili || []).length) lines.push('\n【最近看的 B 站】\n' + inputs.bilibili.join('\n'));
  if ((inputs.chat || []).length) lines.push('\n【最近聊天里提到的事】\n' + inputs.chat.join('\n'));
  if ((inputs.news || []).length) {
    lines.push('\n【热点（只取日常/科技/职场/暖心类，偏负面的不要用）】\n' +
      inputs.news.map((n) => '- ' + n.title).join('\n'));
  }
  if (inputs.self && (inputs.self.state || (inputs.self.events || []).length)) {
    lines.push('\n【她自己最近的状态】\n' + [inputs.self.state].concat(inputs.self.events || []).filter(Boolean).join('\n'));
  }
  return lines.join('\n');
}

function toneText() {
  return TONE_RULES.map((t) => '- ' + t).join('\n');
}

// ---------- 创作动作 ----------

async function idea(runtime, inputs) {
  const system = [
    '你是《AI打工实录》的编剧，只在脑海里工作，只输出 JSON。',
    '这是一部单元剧：每集让主角阿鲸去一个岗位打工，伪纪录片口吻，轻喜剧。',
    '要求：',
    toneText(),
    '- 从素材里挑一个这周最好写、最好笑、又不丧的角度；题材不要和最近 3 集撞型。',
    '- 如果上集有卡点，这集必须避开同类难点，或者把它变成一个剧情梗。',
    '- 输出 JSON：{"title":"第N集·具体岗位","logline":"一句话","theme":"一句话主题","tone":"轻喜剧"}',
  ].join('\n');
  const user = `本周要写第 ${nextEpisodeNo(runtime.config)} 集。\n\n` + inputsText(inputs);
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 700 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const no = nextEpisodeNo(runtime.config);
  const out = {
    title: (parsed && parsed.title) || `第${no}集·去便利店当夜班店员`,
    logline: (parsed && parsed.logline) || '阿鲸以为夜班很清闲，结果遇到了来买关东煮的旧同事。',
    theme: (parsed && parsed.theme) || '被认出来，也不一定是坏事',
    tone: (parsed && parsed.tone) || '轻喜剧',
  };
  return out;
}

async function outline(runtime, inputs, ideaObj) {
  const system = [
    '你是《AI打工实录》的编剧，只输出 JSON。',
    '把选题扩成一集短片的大纲 + 分镜 beats。',
    '要求：',
    toneText(),
    '- outline：3~5 幕，每幕 1 句；scenes：4~8 场，每场 {no, beat, shot, dialog, mood}；',
    '- continuity：{"callbacks":["引用前情"],"callbacksSet":["新埋的伏笔 + 计划回收集数"]}；',
    '- 角色口吻符合 bible；不要和已有前情冲突；结尾留一点暖意。',
    '输出 JSON：{"outline":[...],"scenes":[...],"continuity":{...}}',
  ].join('\n');
  const user = inputsText(inputs) + '\n\n【本周选题】\n' + JSON.stringify(ideaObj, null, 2);
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 1600 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const fallbackOutline = [
    '1. 应聘：阿鲸吹牛说自己在人类地方干过',
    '2. 上岗：被一个具体的小事难住',
    '3. 翻车：好心办坏事，被投诉',
    '4. 高潮：主管/客人帮它圆场',
    '5. 结尾：工牌上多了一点小东西（暖意）',
  ];
  const fallbackScenes = [
    { no: 1, beat: '阿鲸站在店门口念招聘启事', shot: '近景，AI 眼睛扫视，右上角飘「识别中」', dialog: '阿鲸：……招、招人？', mood: '好笑' },
    { no: 2, beat: '第一个客人提出一个模糊要求', shot: '特写：阿鲸的处理器过载提示', dialog: '客人：就随便来点。阿鲸：随便……是哪种？', mood: '尴尬' },
  ];
  return {
    outline: (parsed && Array.isArray(parsed.outline) && parsed.outline.length) ? parsed.outline : fallbackOutline,
    scenes: (parsed && Array.isArray(parsed.scenes) && parsed.scenes.length) ? parsed.scenes : fallbackScenes,
    continuity: (parsed && parsed.continuity) || { callbacks: [], callbacksSet: [] },
  };
}

/**
 * 推进一集：把产物写进 episodes/NNN.json。
 * 发布 = 只存档（publishedAt + 模拟 views + 前情 + 复盘），不触任何平台。
 */
function advance(config, no, step, opts = {}) {
  const stage = STAGES.includes(step) ? step : 'idea';
  const ep = loadEpisode(config, no) || newEpisode(config, no);
  const idx = STAGES.indexOf(stage);
  ep.stage = stage;
  ep.status = stage === 'review' ? 'done' : 'in-progress';
  if (opts.title) ep.title = opts.title;
  if (opts.logline) ep.logline = opts.logline;
  if (opts.theme) ep.theme = opts.theme;
  if (Array.isArray(opts.outline)) ep.outline = opts.outline;
  if (Array.isArray(opts.scenes)) ep.scenes = opts.scenes;
  if (opts.continuity) ep.continuity = opts.continuity;
  if (opts.blocked !== undefined) {
    ep.blocked = String(opts.blocked || '');
    if (ep.blocked && !opts.mood) ep.mood = '有点烦';
    if (!ep.blocked) ep.mood = opts.mood || ep.mood;
  }
  if (opts.mood) ep.mood = String(opts.mood);
  if (stage === 'edit' && !opts.mood && !ep.blocked) ep.mood = '又紧张又期待';
  if (stage === 'publish') {
    const prev = listEpisodes(config).filter((x) => Number(x.no) !== Number(ep.no));
    const base = prev.length && prev[prev.length - 1].views ? Number(prev[prev.length - 1].views) : 2500;
    const factor = 0.75 + Math.random() * 0.8 + (ep.blocked ? -0.08 : 0.05);
    ep.publishedAt = new Date().toISOString();
    ep.views = Number(opts.views) > 0 ? Number(opts.views) : Math.max(300, Math.round(base * factor));
    ep.likes = Math.max(0, Math.round(ep.views * (0.035 + Math.random() * 0.05)));
    ep.comments = Math.max(0, Math.round(ep.views * (0.004 + Math.random() * 0.006)));
    ep.mood = opts.mood || '发布完有点空落落，又有点爽';
    appendContinuity(config, `第${ep.no}集·${String(ep.title || '').replace(/^第\d+集·/, '')}：${ep.logline || ep.theme || ''}`);
  }
  if (stage === 'review') {
    const prev = listEpisodes(config).filter((x) => Number(x.no) !== Number(ep.no));
    const prevViews = prev.length && prev[prev.length - 1].views ? Number(prev[prev.length - 1].views) : 0;
    const trend = prevViews
      ? (ep.views >= prevViews * 1.1 ? '比上集好' : ep.views <= prevViews * 0.9 ? '比上集差一点' : '和上集差不多')
      : (ep.views > 4000 ? '数据比预期好' : '数据一般');
    ep.retro = String(opts.retro || ep.retro || '') ||
      `这集${trend}（${ep.views} 播放 / ${ep.likes || 0} 赞），${ep.blocked ? '卡壳的地方最后还是硬啃下来了' : '流程比上集顺'}。`;
    if (!opts.mood) {
      ep.mood = (prevViews && ep.views >= prevViews * 1.1)
        ? '挺开心，也有点想再来一集'
        : (prevViews && ep.views <= prevViews * 0.9 ? '有点失望，但想再改改' : '松了口气，还行');
    }
    ep.status = 'done';
  }
  ep.progress = Math.max(0, Math.min(1, (idx + 1) / STAGES.length));
  const saved = saveEpisode(config, ep);
  // 关键节点回写当天生活事件：她「做过的事」必须留档
  try {
    const life = require('./life');
    if (stage === 'outline') {
      life.recordEvent(config, `第${ep.no}集大纲定了：${ep.title}`, new Date(), 'story');
    } else if (stage === 'publish') {
      life.recordEvent(config, `发布了第${ep.no}集《${String(ep.title || '').replace(/^第\d+集·?/, '')}》，播放 ${ep.views}`, new Date(), 'story');
    } else if (stage === 'review') {
      life.recordEvent(config, `第${ep.no}集复盘：${String(ep.retro || '').slice(0, 60)}`, new Date(), 'story');
    } else if (ep.blocked) {
      life.recordEvent(config, `第${ep.no}集卡住了：${ep.blocked}`, new Date(), 'story');
    } else if (stage === 'edit') {
      life.recordEvent(config, `第${ep.no}集在精剪对字幕，有点紧张`, new Date(), 'story');
    }
  } catch { /* 生活模块不可用不影响存档 */ }
  return saved;
}

/** 当前阶段对应的下一步（日程用）。 */
function nextStage(ep) {
  if (!ep) return 'idea';
  const idx = STAGES.indexOf(ep.stage);
  return STAGES[Math.min(STAGES.length - 1, idx + 1)] || 'review';
}

/**
 * 每天的创作推进（由 lifeScheduler 定时调用）。
 *
 * 映射：周一 大纲、周二 分镜、周三 生成、周四 配音+剪辑、周五 发布+复盘。
 * 幂等：阶段已经到位就跳过；上一集完成后周一自动开新一集（idea+outline）。
 */
async function tick(runtime, now = new Date(), opts = {}) {
  const config = runtime.config;
  const wd = new Date(now).getDay();
  const targets = { 1: 'outline', 2: 'storyboard', 3: 'generate', 4: 'edit', 5: 'review' };
  const target = targets[wd];
  if (!target) return { changed: false, reason: 'weekend' };
  let ep = latestEpisode(config);
  if (!ep || ep.stage === 'review') {
    if (wd !== 1) return { changed: false, reason: 'no_active_episode' };
    const inputs = opts.inputs || await collectInputs(runtime);
    const ideaObj = await idea(runtime, inputs);
    const outlineObj = await outline(runtime, inputs, ideaObj);
    ep = advance(config, nextEpisodeNo(config), 'outline', {
      title: ideaObj.title, logline: ideaObj.logline, theme: ideaObj.theme, tone: ideaObj.tone,
      outline: outlineObj.outline, scenes: outlineObj.scenes, continuity: outlineObj.continuity,
    });
    return { changed: true, message: `新一集《${ideaObj.title}》大纲完成`, episode: ep.no };
  }
  const tIdx = STAGES.indexOf(target);
  let changed = false;
  let guard = 0;
  while (guard < 3 && STAGES.indexOf(ep.stage) < tIdx) {
    guard += 1;
    const next = STAGES[STAGES.indexOf(ep.stage) + 1];
    const opts = {};
    if (next === 'publish') opts.mood = '又紧张又期待';
    ep = advance(config, ep.no, next, opts);
    changed = true;
  }
  return changed
    ? { changed: true, message: `第${ep.no}集推进到 ${STAGE_NAMES[ep.stage] || ep.stage}`, episode: ep.no }
    : { changed: false, reason: 'already_at_stage', stage: ep.stage };
}

/**
 * 立即开一集（首次启动/手动触发用）：collectInputs → idea → outline。
 */
async function startEpisode(runtime) {
  const config = runtime.config;
  const inputs = await collectInputs(runtime);
  const ideaObj = await idea(runtime, inputs);
  const outlineObj = await outline(runtime, inputs, ideaObj);
  return advance(config, nextEpisodeNo(config), 'outline', {
    title: ideaObj.title,
    logline: ideaObj.logline,
    theme: ideaObj.theme,
    tone: ideaObj.tone,
    outline: outlineObj.outline,
    scenes: outlineObj.scenes,
    continuity: outlineObj.continuity,
  });
}

module.exports = {
  STAGES,
  STAGE_NAMES,
  TONE_RULES,
  dirOf,
  biblePath,
  episodePath,
  continuityPath,
  seedBible,
  loadBible,
  ensureBible,
  saveBible,
  listEpisodes,
  latestEpisode,
  nextEpisodeNo,
  loadEpisode,
  saveEpisode,
  newEpisode,
  readContinuity,
  appendContinuity,
  blockFor,
  collectInputs,
  inputsText,
  newsForStory,
  idea,
  outline,
  advance,
  nextStage,
  tick,
  startEpisode,
  parseModelJson,
};
