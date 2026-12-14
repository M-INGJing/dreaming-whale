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
const DRAFT_LABELS = { storyboard: '分镜', assets: '画面', voiceover: '配音', edit: '精剪' };

function draftSummary(ep) {
  const out = [];
  if (Array.isArray(ep.outline) && ep.outline.length) out.push('大纲');
  const d = (ep && ep.drafts) || {};
  for (const key of ['storyboard', 'assets', 'voiceover', 'edit']) {
    const v = d[key];
    if (Array.isArray(v) ? v.length : Boolean(v)) out.push(DRAFT_LABELS[key]);
  }
  return out;
}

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
  const fact = Number(ep.no) === 1
    ? '｜这是第1集（首集，没有上集/第0集）'
    : `｜这是第${ep.no}集`;
  const drafts = draftSummary(ep);
  const draftText = drafts.length ? `｜稿件：${drafts.join('/')}` : '';
  return `【这周剧】${title}（${stage}${extra}）${what}${draftText}${fact}`;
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

async function idea(runtime, inputs, opts = {}) {
  const no = Number(opts && opts.no) > 0 ? Number(opts.no) : nextEpisodeNo(runtime.config);
  const system = [
    '你是《AI打工实录》的选题策划，只输出 JSON。',
    '每一集是一个单元剧：阿鲸去干一份新活/新兼职，AI 打工人视角，轻喜剧+治愈。',
    '要求',
    toneText(),
    '- 从素材里挑一个这周最好写、最好笑、又不丧的角度；题材不要和最近 3 集撞型。',
    '- 如果上集有卡点，这集选题要避开同类难点，或者把它变成一个剧情梗。',
    '- title：《第N集·有梗的副标题》；logline：一句话写清「谁想干嘛 → 怎么翻车 → 怎么收」（30~60 字）；theme：一句人话主题（20~40 字）；tone：轻喜剧/治愈。',
    '- hook：开场 30 秒抓人的画面或事件（30~60 字）；twist：中段最大反转或笑点（30~60 字）；ending：结尾暖点/回味（30~60 字）。',
    '只输出 JSON：{"title":"...","logline":"...","theme":"...","tone":"...","hook":"...","twist":"...","ending":"..."}',
  ].join('\n');
  const user = `这次要写第 ${no} 集\n\n` + inputsText(inputs);
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 900 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const out = {
    title: (parsed && parsed.title) || `第${no}集·去当午夜便利店店员`,
    logline: (parsed && parsed.logline) || '阿鲸为了攒工分去便利店上夜班，结果遇上一位只买一颗糖的奇怪客人。',
    theme: (parsed && parsed.theme) || '顺手帮一把，也是一种聪明。',
    tone: (parsed && parsed.tone) || '轻喜剧',
    hook: (parsed && parsed.hook) || '开场阿鲸信心满满地掏出排班表，下一秒关东煮锅盖被猫掀翻。',
    twist: (parsed && parsed.twist) || '她以为最难缠的客人，其实只是想把糖留给晚归的人。',
    ending: (parsed && parsed.ending) || '阿鲸把多送的那颗糖揣进兜里，工牌上多了一枚糖纸贴纸。',
  };
  return out;
}

/** 大纲条目归一化成字符串：模型可能返回 {act, scene, content} 这种对象。 */
function normalizeOutline(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item, i) => {
    if (typeof item === 'string') return item.trim();
    if (item && typeof item === 'object') {
      const head = [item.act != null ? `第${item.act}幕` : `第${i + 1}幕`, item.scene || item.title || item.name || '']
        .filter(Boolean).join('｜');
      let body = item.content || item.text || item.summary || item.description || item.desc || '';
      if (Array.isArray(body)) body = body.join('；');
      if (!body) body = Object.values(item).filter((v) => typeof v === 'string').join('；');
      return `${head}：${String(body || '').trim()}`;
    }
    return String(item || '').trim();
  }).filter(Boolean);
}

/** 分镜归一化：dialog 可能是数组；缺字段补空串，避免下游按字符串处理时报错。 */
function normalizeScenes(list) {
  if (!Array.isArray(list)) return [];
  return list.map((sc, i) => {
    if (!sc || typeof sc !== 'object') return { no: i + 1, beat: String(sc || ''), shot: '', dialog: '', mood: '' };
    const dialog = Array.isArray(sc.dialog) ? sc.dialog.join('\n') : String(sc.dialog || '');
    return {
      ...sc,
      no: Number(sc.no) || i + 1,
      beat: String(sc.beat || sc.action || ''),
      shot: String(sc.shot || sc.camera || ''),
      dialog,
      mood: String(sc.mood || ''),
    };
  });
}

async function outline(runtime, inputs, ideaObj) {
  const system = [
    '你是《AI打工实录》的编剧，只输出 JSON。',
    '根据选题写一集 2~3 分钟短剧的详细大纲 + 分镜初稿。',
    '要求',
    toneText(),
    '- outline：5~7 幕连续剧情，每幕 100~160 字（不是一句话概括）；每幕写清：场景、阿鲸想干什么、怎么翻车或升级、笑点或反转、结尾留什么钩子；整集节奏要「开场抓人 → 麻烦升级 → 反转/高潮 → 暖收尾」。',
    '- scenes：6~10 场，每场 {no, beat（60~100 字具体动作）, shot（景别/镜头）, dialog（2~4 句有梗的口语台词，标清谁说的）, mood}；台词要有笑点，别写成说明书。',
    '- 主角是阿鲸（AI 打工人），别偏题；结尾要暖；不要负面、不要丧、不要讽刺弱者。',
    '- continuity：{"callbacks":["回收前面哪句/哪集"],"callbacksSet":["这集埋的梗 + 计划哪集回收"]}。',
    '只输出 JSON：{"outline":[...],"scenes":[...],"continuity":{...}}',
  ].join('\n');
  const user = inputsText(inputs) + '\n\n【这集选题】\n' + JSON.stringify(ideaObj, null, 2);
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 3200 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const fallbackOutline = [
    '1. 应聘：阿鲸信心满满地来报到，掏出自己做的「效率优化方案」，主管欲言又止。',
    '2. 上岗：第一单就遇上怪客人，阿鲸按流程硬套，结果把简单的事办得越来越复杂。',
    '3. 升级：围观的人越来越多，场面开始失控，阿鲸越急越出错，恨不得给自己按暂停键。',
    '4. 反转：一个最不 AI 的办法意外解决了问题，阿鲸愣在原地，第一次怀疑自己的算法。',
    '5. 收尾：主管没说什么，只在她工牌上贴了一枚小贴纸；阿鲸嘴上嫌弃，回头偷偷按了按。',
  ];
  const fallbackScenes = [
    { no: 1, beat: '阿鲸站在门口深呼吸，怀里抱着打印好的方案，纸角被风吹得直翻。', shot: '中景：门口逆光，她的影子被拉得很长', dialog: '阿鲸：根据我的计算，今天只需要 47 分钟。', mood: '自信又好笑' },
    { no: 2, beat: '一上岗就出了岔子，她按流程念出第一条指令，对面的人一脸问号。', shot: '特写：她推了推工牌，屏幕弹出提示框', dialog: '阿鲸：请稍等，正在为您匹配最优解……匹配失败？', mood: '尴尬' },
    { no: 3, beat: '局面越来越乱，她急得把方案翻到最后一页，发现上面只写着「随机应变」。', shot: '近景：稿纸被翻乱，旁边的人憋笑', dialog: '阿鲸：谁写的随机应变？哦，是我自己。', mood: '抓狂好笑' },
    { no: 4, beat: '她放弃算法，用最笨的办法把事情一件件做完，反而把对方逗笑了。', shot: '全景：她蹲在地上收拾残局，抬头跟着笑', dialog: '阿鲸：算法没算到这个，但我算到了你会笑。', mood: '温暖' },
    { no: 5, beat: '收尾时她悄悄把滑落的工牌扶正，上面多了一枚歪歪的贴纸。', shot: '特写：工牌上多出的贴纸，背景是暖黄的灯', dialog: '主管：明天还来吗？阿鲸：……来。', mood: '治愈' },
  ];
  const realOutline = parsed && Array.isArray(parsed.outline) ? normalizeOutline(parsed.outline) : [];
  const realScenes = parsed && Array.isArray(parsed.scenes) ? normalizeScenes(parsed.scenes) : [];
  return {
    outline: realOutline.length ? realOutline : fallbackOutline,
    scenes: realScenes.length ? realScenes : fallbackScenes,
    continuity: (parsed && parsed.continuity) || { callbacks: [], callbacksSet: [] },
  };
}

/** 分镜脚本（Tue 的稿）：把大纲/分镜初稿落成可直接拍的 8~12 个镜头。 */
async function writeStoryboard(runtime, ep) {
  const system = [
    '你是《AI打工实录》的分镜师，只输出 JSON。',
    '根据已定大纲与分镜初稿，写一版可直接拿去拍 / 生成的【分镜脚本】。',
    '要求',
    toneText(),
    '- storyboard：8~12 个镜头，按时间顺序；每镜 {no, scene（对应第几幕/场景名）, shot（景别+机位/构图）, action（画面里发生什么，40~80 字，具体到动作和表情）, dialog（这镜台词/旁白，可空，标清谁说的）, gag（这镜的笑点或信息点，20 字内）, seconds（2~8 秒）}。',
    '- 全片 120~180 秒；前 5 秒必须抓人（冲突/反差/怪画面），最后 5 秒必须暖或有余味。',
    '- 阿鲸是主角；台词口语、有梗、短，别写成说明书。',
    '只输出 JSON：{"storyboard":[...]}',
  ].join('\n');
  const user = `本集：${ep.title}\n主题：${ep.theme || ''}\n一句话：${ep.logline || ''}\n\n【大纲】\n${(ep.outline || []).map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\n【分镜初稿】\n${JSON.stringify(ep.scenes || [], null, 2)}`;
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 2600 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const fromModel = parsed && Array.isArray(parsed.storyboard) ? parsed.storyboard.filter((x) => x && typeof x === 'object') : [];
  if (fromModel.length) return fromModel;
  return (ep.scenes || []).map((s, i) => ({
    no: i + 1,
    scene: s.no || i + 1,
    shot: s.shot || '中景',
    action: s.beat || '',
    dialog: s.dialog || '',
    gag: s.mood || '',
    seconds: 8,
  }));
}

/** 画面清单（Wed 的稿）：每个镜头一条 AI 画面 prompt。 */
async function writeAssets(runtime, ep) {
  const bible = loadBible(runtime.config) || {};
  const cast = (bible.characters || []).map((c) => `${c.name}（${c.trait || ''}）`).join('；');
  const system = [
    '你是《AI打工实录》的画面导演，只输出 JSON。',
    '根据分镜脚本写一份 AI 画面生成清单。',
    '要求',
    toneText(),
    `- 角色外观要统一：${cast || '阿鲸（AI 打工人，工牌），橘猫，主管'}。`,
    '- assets：每个镜头一条 {no（对应分镜号）, prompt（中文画面描述：角色+动作+场景+构图+光线+风格，60~120 字）, negative（不要出现什么）, style（统一风格关键词）}。',
    '- 风格统一：轻喜剧、暖色、干净、有生活气；不要把画面写成文字海报。',
    '只输出 JSON：{"assets":[...]}',
  ].join('\n');
  const user = `本集：${ep.title}\n\n【分镜】\n${JSON.stringify(ep.drafts && ep.drafts.storyboard ? ep.drafts.storyboard : ep.scenes || [], null, 2)}`;
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 2600 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const fromModel = parsed && Array.isArray(parsed.assets) ? parsed.assets.filter((x) => x && typeof x === 'object') : [];
  if (fromModel.length) return fromModel;
  const shots = (ep.drafts && ep.drafts.storyboard) || ep.scenes || [];
  return shots.map((s, i) => ({
    no: s.no || i + 1,
    prompt: `${s.shot || '中景'}：${s.action || s.beat || ''}`,
    negative: '多余手指、文字水印、血腥暴力',
    style: '轻喜剧 暖色 扁平插画 干净背景',
  }));
}

/** 配音稿（Thu 的稿）：逐镜台词/旁白 + 语气。 */
async function writeVoice(runtime, ep) {
  const system = [
    '你是《AI打工实录》的配音导演，只输出 JSON。',
    '根据分镜和台词，整理一份配音稿。',
    '要求',
    toneText(),
    '- voiceover：10~20 句，{no（镜头号）, who（阿鲸/主管/旁白/其他角色）, line（口语台词，尽量短，8~24 字）, tone（语气，如：嘴硬、心虚、憋笑）}。',
    '- 阿鲸的声音：年轻、嘴硬心软、语速偏快；旁白只留少量，不要喧宾夺主。',
    '- 台词要有梗、能听懂，别书面语；不要负面、不要丧。',
    '- notes：一句整体配音提示（30~60 字）。',
    '只输出 JSON：{"voiceover":[...],"notes":"..."}',
  ].join('\n');
  const user = `本集：${ep.title}\n\n【分镜/场景】\n${JSON.stringify((ep.drafts && ep.drafts.storyboard) || ep.scenes || [], null, 2)}`;
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 2000 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const fromModel = parsed && Array.isArray(parsed.voiceover) ? parsed.voiceover.filter((x) => x && typeof x === 'object') : [];
  if (fromModel.length) {
    return { voiceover: fromModel, notes: String((parsed && parsed.notes) || '') };
  }
  const lines = [];
  for (const s of (ep.scenes || [])) {
    const text = String(s.dialog || '').replace(/[A-Za-z]+：/g, '').trim();
    if (text) lines.push({ no: s.no || lines.length + 1, who: '阿鲸', line: text.slice(0, 24), tone: '嘴硬、认真' });
  }
  return { voiceover: lines, notes: '语速偏快，笑点处别急着念完；结尾放软。' };
}

/** 精剪方案（Thu/Fri 的稿）：节奏、字幕金句、BGM 点。 */
async function writeEdit(runtime, ep) {
  const system = [
    '你是《AI打工实录》的剪辑师，只输出 JSON。',
    '根据分镜与配音稿，写一份精剪方案。',
    '要求',
    toneText(),
    '- edit：{rhythm（剪辑节奏说明，40~80 字）, cuts（[{at（大致时间点，如 00:12）, note}]，3~6 条）, subtitles（5~8 条字幕金句/花字，短、有梗）, bgm（BGM 风格与音效点，一句）, hooks（2~3 个封面标题或开场钩子，短）}。',
    '- 不要写成论文；每条都要能直接落地。',
    '只输出 JSON：{"edit":{...}}',
  ].join('\n');
  const user = `本集：${ep.title}\n\n【分镜】\n${JSON.stringify((ep.drafts && ep.drafts.storyboard) || ep.scenes || [], null, 2)}\n\n【配音】\n${JSON.stringify((ep.drafts && ep.drafts.voiceover) || [], null, 2)}`;
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 2000 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  const edit = parsed && parsed.edit && typeof parsed.edit === 'object' ? parsed.edit : null;
  if (edit && (edit.rhythm || (Array.isArray(edit.subtitles) && edit.subtitles.length))) {
    return {
      rhythm: String(edit.rhythm || ''),
      cuts: Array.isArray(edit.cuts) ? edit.cuts : [],
      subtitles: Array.isArray(edit.subtitles) ? edit.subtitles : [],
      bgm: String(edit.bgm || ''),
      hooks: Array.isArray(edit.hooks) ? edit.hooks : [],
    };
  }
  return {
    rhythm: '前 5 秒快切抓人，中段用停顿放大尴尬，结尾放慢留暖。',
    cuts: [{ at: '00:05', note: '开场冲突先给结果，再回放' }, { at: '01:20', note: '反转处留半秒静默' }],
    subtitles: ['根据我的计算……', '随机应变？谁写的？', '算法没算到，但我算到你会笑'],
    bgm: '轻快鼓点 + 结尾钢琴单音',
    hooks: ['AI 打工人今天又翻车了', '她掏出一本《随机应变》'],
  };
}

const DRAFT_STAGE_MAP = { storyboard: 'storyboard', generate: 'assets', voice: 'voiceover', edit: 'edit' };

async function draftFor(runtime, ep, stage) {
  if (stage === 'storyboard') return { storyboard: await writeStoryboard(runtime, ep) };
  if (stage === 'generate') return { assets: await writeAssets(runtime, ep) };
  if (stage === 'voice') {
    const out = await writeVoice(runtime, ep);
    return { voiceover: out.voiceover || [], voiceNotes: out.notes || '' };
  }
  if (stage === 'edit') return { edit: await writeEdit(runtime, ep) };
  return {};
}

function hasDraft(ep, stage) {
  if (!ep) return false;
  if (stage === 'outline') return Array.isArray(ep.outline) && ep.outline.length > 0;
  const key = DRAFT_STAGE_MAP[stage];
  if (!key) return true;
  const v = (ep.drafts || {})[key];
  return Array.isArray(v) ? v.length > 0 : Boolean(v);
}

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
  if (opts.drafts && typeof opts.drafts === 'object') {
    ep.drafts = { ...(ep.drafts || {}), ...opts.drafts };
  }
  if (opts.resetDrafts) ep.drafts = {};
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
  try {
    const life = require('./life');
    if (opts.noEvent) return saved;
    const d = opts.drafts || {};
    if (stage === 'outline') {
      life.recordEvent(config, `第${ep.no}集大纲定了：${ep.title}`, new Date(), 'story');
    } else if (Array.isArray(d.storyboard) && d.storyboard.length) {
      life.recordEvent(config, `第${ep.no}集分镜写好了：${d.storyboard.length} 个镜头`, new Date(), 'story');
    } else if (Array.isArray(d.assets) && d.assets.length) {
      life.recordEvent(config, `第${ep.no}集画面清单写好了：${d.assets.length} 条 AI 画面提示`, new Date(), 'story');
    } else if (Array.isArray(d.voiceover) && d.voiceover.length) {
      life.recordEvent(config, `第${ep.no}集配音稿写好了：${d.voiceover.length} 句台词`, new Date(), 'story');
    } else if (d.edit) {
      life.recordEvent(config, `第${ep.no}集精剪方案写好了`, new Date(), 'story');
    } else if (stage === 'publish') {
      life.recordEvent(config, `发布了第${ep.no}集《${String(ep.title || '').replace(/^第\d+集·?/, '')}》，播放 ${ep.views}`, new Date(), 'story');
    } else if (stage === 'review') {
      life.recordEvent(config, `第${ep.no}集复盘：${String(ep.retro || '').slice(0, 60)}`, new Date(), 'story');
    } else if (ep.blocked) {
      life.recordEvent(config, `第${ep.no}集卡住了：${ep.blocked}`, new Date(), 'story');
    } else if (stage === 'edit') {
      life.recordEvent(config, `第${ep.no}集在精剪对字幕，有点紧张`, new Date(), 'story');
    }
  } catch { /* 生活模块不可用时只存档 */ }
  return saved;
}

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
  const when = new Date(now);
  const wd = when.getDay();
  const fallbackTargets = { 1: 'outline', 2: 'storyboard', 3: 'generate', 4: 'edit', 5: 'review' };
  // 先看她此刻真实日程在干什么：日程块带了 stage（写大纲/磨分镜/生成/配音/精剪/发布）
  let target = opts.stage || null;
  let fromBlock = false;
  if (!target) {
    try {
      const life = require('./life');
      const day = life.ensureDay(config, when);
      const cur = life.currentBlock(day, when);
      if (cur && cur.stage && STAGES.includes(cur.stage)) {
        target = cur.stage;
        fromBlock = true;
      }
    } catch { /* 日程读不到就走星期兜底 */ }
  }
  if (!target) {
    // 没有日程块可依据时，才按星期兜底；而且只在白天干活，不在半夜偷偷写
    const hour = when.getHours();
    if (hour < 8 || hour >= 21) return { changed: false, reason: 'off_hours' };
    target = fallbackTargets[wd];
  }
  if (!target) return { changed: false, reason: 'weekend' };

  let ep = latestEpisode(config);
  if (!ep || ep.stage === 'review' || ep.status === 'done') {
    if (!['idea', 'outline'].includes(target)) return { changed: false, reason: 'no_active_episode' };
    const inputs = opts.inputs || await collectInputs(runtime);
    const ideaObj = await idea(runtime, inputs);
    const outlineObj = await outline(runtime, inputs, ideaObj);
    ep = advance(config, nextEpisodeNo(config), 'outline', {
      title: ideaObj.title,
      logline: ideaObj.logline,
      theme: ideaObj.theme,
      tone: ideaObj.tone,
      outline: outlineObj.outline,
      scenes: outlineObj.scenes,
      continuity: outlineObj.continuity,
    });
    return { changed: true, message: `新一集《${ideaObj.title}》开写了：大纲 + ${outlineObj.scenes.length} 场分镜初稿`, episode: ep.no };
  }

  const tIdx = STAGES.indexOf(target);
  let changed = false;
  let guard = 0;
  while (guard < STAGES.length && STAGES.indexOf(ep.stage) < tIdx) {
    guard += 1;
    const next = STAGES[STAGES.indexOf(ep.stage) + 1];
    const drafts = await draftFor(runtime, ep, next);
    ep = advance(config, ep.no, next, { drafts });
    changed = true;
  }
  // 已经在目标阶段（比如上午写大纲、下午磨分镜，而分镜稿还没落盘）：补写这一阶段的稿
  if (fromBlock && !hasDraft(ep, target) && DRAFT_STAGE_MAP[target]) {
    const drafts = await draftFor(runtime, ep, target);
    if (drafts && Object.keys(drafts).length) {
      ep = advance(config, ep.no, target, { drafts });
      changed = true;
    }
  }
  return changed
    ? { changed: true, message: `第${ep.no}集推进到 ${STAGE_NAMES[ep.stage] || ep.stage}`, episode: ep.no }
    : { changed: false, reason: 'already_at_stage', stage: ep.stage };
}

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

/**
 * 聊天里提到剧/第N集时，给她看的详细剧情（大纲 + 分镜台词摘要）。
 * 只在聊天涉及剧情时注入，避免每轮都占预算。
 */
function chatBlock(config, opts = {}) {
  const ep = latestEpisode(config);
  if (!ep) return '';
  const lines = [`【这周剧·详细剧情】第${ep.no}集《${String(ep.title || '').replace(/^第\d+集·?/, '')}》`];
  if (ep.theme) lines.push('主题：' + ep.theme);
  if (ep.logline) lines.push('一句话：' + ep.logline);
  const outline = Array.isArray(ep.outline) ? ep.outline : [];
  if (outline.length) {
    lines.push('大纲：');
    outline.forEach((o, i) => lines.push(`${i + 1}. ${String(o).slice(0, 150)}`));
  }
  const scenes = Array.isArray(ep.scenes) ? ep.scenes : [];
  if (scenes.length) {
    lines.push(`分镜（${scenes.length} 场）：`);
    scenes.slice(0, 6).forEach((sc, i) => {
      const beat = String(sc.beat || '').slice(0, 80);
      const dialog = String(sc.dialog || '').replace(/\n/g, ' / ').slice(0, 70);
      lines.push(`- 镜${sc.no || i + 1}：${beat}${dialog ? '｜台词：' + dialog : ''}`);
    });
  }
  const drafts = draftSummary(ep);
  if (drafts.length) lines.push('已有稿件：' + drafts.join('、'));
  lines.push('（以上是你能讲出来的剧情细节；对方问起就按这个讲，别只说标题。对方要求改剧情时，你已经改了的话就按新版讲。）');
  return lines.join('\n');
}

/** 判断聊天是不是在让她写/改/继续写故事。 */
function detectChatIntent(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const epMatch = t.match(/第\s*(\d+)\s*集/);
  const targetNo = epMatch ? Number(epMatch[1]) : 0;
  const storyWord = /(剧情|大纲|分镜|脚本|故事|第\s*\d+\s*集|这一集|这集|下一集|下集|主角|阿鲸|人物|角色|结尾|结局|桥段|台词)/.test(t);
  // 问「改成什么了/讲什么」不是改，别误触发
  const asksWhat = /(改成|换成|变成|写成)(什么|啥|哪)|什么了|成了什么|是什么|是啥|讲什么|讲啥|说了什么/.test(t);
  // 1) 改剧情
  if (storyWord && /(改|换|调整|删|去掉|重写|反过来|不要|别让|加个|加一个|加段)/.test(t)) {
    if (!asksWhat && !/^(怎么|为什么|为啥|啥|什么|哪)/.test(t)) return { kind: 'revise', targetNo, raw: t };
  }
  if (storyWord && !asksWhat && /(结局|结尾|开头|剧情|大纲|分镜|人设|角色|桥段|台词).{0,14}(改成|换成|改一下|改改|改得|调整成)|把.{1,24}(改成|换成)|加个?(角色|人物|桥段|反转|梗|情节)/.test(t)) {
    return { kind: 'revise', targetNo, raw: t };
  }
  // 2) 继续写 / 写某一阶段（问句「分镜写了吗」不算）
  const isQuestion = /[?？]/.test(t) || /(吗|呢|什么|啥|怎么|哪|了没|了吗|写完没)/.test(t);
  const stageMap = [
    [/(分镜|storyboard)/i, 'storyboard'],
    [/(画面|素材|生成)/, 'generate'],
    [/(配音|台词稿|voice)/i, 'voice'],
    [/(精剪|剪辑|字幕|edit)/i, 'edit'],
    [/(发布|存档)/, 'publish'],
    [/(复盘|总结)/, 'review'],
  ];
  if (!isQuestion && /(继续写|接着写|往下写|推进|写下去|继续做|把.{0,8}写完|继续写下去)/.test(t)) {
    let stage = null;
    for (const [re, st] of stageMap) { if (re.test(t)) { stage = st; break; } }
    return { kind: 'continue', stage, targetNo, raw: t };
  }
  const stageHit = stageMap.find(([re]) => re.test(t));
  if (!isQuestion && stageHit && /(写|做|弄|出|来|开始|帮我|给我)/.test(t)) {
    return { kind: 'continue', stage: stageHit[1], targetNo, raw: t };
  }
  // 3) 写一集 / 下一集（问句不算）
  if (!isQuestion && /(写|开|来|构思|整|创作).{0,8}(一集|新一集|新集|个故事|一集故事)|写下一集|开新集|新的?一集|下一集(写|讲|是)?(什么|啥)?/.test(t)) {
    return { kind: 'write', targetNo, raw: t };
  }
  if (!isQuestion && /(写|编).{0,6}第\s*\d+\s*集/.test(t)) return { kind: 'write', targetNo, raw: t };
  return null;
}

/** 按聊天要求改写当前集剧情（整段替换大纲/分镜，清掉旧稿件等重写）。 */
async function revise(runtime, instruction) {
  const config = runtime.config;
  const ep = latestEpisode(config);
  if (!ep) return { ok: false, reason: 'no_episode' };
  const system = [
    '你是《AI打工实录》的编剧，只输出 JSON。',
    '对方在聊天里对当前这一集提出了修改要求；在保持轻喜剧/治愈基调、人物设定和已有笑点的前提下，按对方要求改剧情。',
    '要求',
    toneText(),
    '- 输出完整的新版：outline（5~7 幕，每幕 100~160 字）、scenes（6~10 场，含 beat/shot/dialog/mood，dialog 用字符串）、title/logline/theme（若改动涉及才改，否则保持原样）。',
    '- 改完要能直接替换原剧情，不是只写 diff；保持和前面集的伏笔连贯。',
    '- changeNote：一句话说明你改了什么（20~40 字）。',
    '只输出 JSON：{"title":"...","logline":"...","theme":"...","outline":[...],"scenes":[...],"changeNote":"..."}',
  ].join('\n');
  const user = `【当前集】\n${JSON.stringify({ no: ep.no, title: ep.title, theme: ep.theme, logline: ep.logline, outline: ep.outline, scenes: ep.scenes }, null, 2)}\n\n【对方的修改要求】\n${String(instruction || '').slice(0, 400)}`;
  let parsed = null;
  try {
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }], thinking: false, maxTokens: 3200 });
    parsed = parseModelJson(raw);
  } catch { parsed = null; }
  if (!parsed || (!Array.isArray(parsed.outline) && !Array.isArray(parsed.scenes))) {
    return { ok: false, reason: 'model_failed' };
  }
  const outline = Array.isArray(parsed.outline) ? normalizeOutline(parsed.outline) : ep.outline;
  const scenes = Array.isArray(parsed.scenes) ? normalizeScenes(parsed.scenes) : ep.scenes;
  const updated = advance(config, ep.no, ep.stage, {
    title: parsed.title || ep.title,
    logline: parsed.logline || ep.logline,
    theme: parsed.theme || ep.theme,
    outline, scenes,
    resetDrafts: true,
    noEvent: true,
  });
  const changeNote = String(parsed.changeNote || '').trim() || '大纲和分镜已按你的要求更新';
  try {
    const life = require('./life');
    life.recordEvent(config, `第${ep.no}集剧情改了：${changeNote.slice(0, 50)}`, new Date(), 'story');
  } catch { /* 忽略 */ }
  return { ok: true, episode: updated, changeNote, outlineCount: outline.length };
}

/** 立刻往下写一段（可选指定阶段）：分镜 → 画面 → 配音 → 精剪 → 发布 → 复盘。 */
async function writeNext(runtime, targetStage = null) {
  const config = runtime.config;
  let ep = latestEpisode(config);
  if (!ep || ep.stage === 'review' || ep.status === 'done') {
    ep = await startEpisode(runtime);
    return { ok: true, episode: ep, label: STAGE_NAMES[ep.stage] || ep.stage, wrote: '大纲+分镜初稿' };
  }
  let target = targetStage && STAGES.includes(targetStage) ? targetStage : null;
  if (!target) {
    target = STAGES[Math.min(STAGES.length - 1, STAGES.indexOf(ep.stage) + 1)] || 'review';
  }
  if (STAGES.indexOf(target) <= STAGES.indexOf(ep.stage)) {
    target = STAGES[Math.min(STAGES.length - 1, STAGES.indexOf(ep.stage) + 1)] || 'review';
  }
  const wrote = [];
  let guard = 0;
  while (guard < STAGES.length && STAGES.indexOf(ep.stage) < STAGES.indexOf(target)) {
    guard += 1;
    const next = STAGES[STAGES.indexOf(ep.stage) + 1];
    const drafts = await draftFor(runtime, ep, next);
    ep = advance(config, ep.no, next, { drafts });
    wrote.push(STAGE_NAMES[next] || next);
  }
  if (DRAFT_STAGE_MAP[ep.stage] && !hasDraft(ep, ep.stage)) {
    const drafts = await draftFor(runtime, ep, ep.stage);
    if (Object.keys(drafts).length) {
      ep = advance(config, ep.no, ep.stage, { drafts });
      wrote.push(STAGE_NAMES[ep.stage] || ep.stage);
    }
  }
  return { ok: true, episode: ep, label: STAGE_NAMES[ep.stage] || ep.stage, wrote: wrote.join('+') };
}

/** 聊天说「写一集/下一集」：当前集没做完就接着写；做完了才开新集。 */
async function writeNewOrNext(runtime, targetNo = 0) {
  const config = runtime.config;
  const latest = latestEpisode(config);
  const active = latest && latest.stage !== 'review' && latest.status !== 'done';
  if (active && (!targetNo || targetNo <= latest.no)) {
    const out = await writeNext(runtime);
    return { ok: true, continued: true, episode: out.episode, label: out.label, wrote: out.wrote };
  }
  const ep = await startEpisode(runtime);
  return { ok: true, continued: false, episode: ep, outlineCount: (ep.outline || []).length };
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
  writeStoryboard,
  writeAssets,
  writeVoice,
  writeEdit,
  draftFor,
  hasDraft,
  normalizeOutline,
  normalizeScenes,
  chatBlock,
  detectChatIntent,
  revise,
  writeNext,
  writeNewOrNext,
  advance,
  nextStage,
  tick,
  startEpisode,
  parseModelJson,
};
