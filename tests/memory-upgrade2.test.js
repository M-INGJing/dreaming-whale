'use strict';

/**
 * 长期记忆第二轮升级：
 *   1) 记忆卫生：偏好过滤（图片描述/一次性状态/互动记录/助手自己的事）、去重、pinned 置顶与免淘汰；
 *   2) 「忘掉」闭环：墓碑落盘，原文/episode/事件/摘要/再抽取一起屏蔽；重新「记住」解除；
 *   3) 查询扩展：词典 + LLM 扩词、最近话题兜底、换说法评估集；
 *   4) episode 档案回填（老数据不再只靠事件反推）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recall = require('../src/memory/recall');
const retrieval = require('../src/memory/retrieval');
const personCard = require('../src/memory/personCard');
const extractor = require('../src/memory/extractor');
const format = require('../src/memory/format');
const { Store } = require('../src/memory/store');
const { LIMITS } = require('../src/memory/constants');
const { Bot } = require('../src/pipeline/chat');
const { DEFAULT_CONFIG } = require('../src/infra/config');

const DAY = 86400000;
const NOW = Date.parse('2026-12-15T10:00:00+08:00');

function plainChat(messages = [], episodes = [], people = []) {
  return {
    chatId: 'wechat:u:test',
    messages: messages.map((m, i) => ({
      id: m.id || `msg_${i + 1}`, seq: m.seq || i + 1, role: m.role || 'user',
      name: m.name || '小海', uid: 'u1', text: m.text, ts: m.ts || (NOW - (messages.length - i) * 60000),
    })),
    episodes,
    people: new Map(people.map((c) => [c.uid, c])),
    meta: { episode: null, forgotten: [] },
  };
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch { /* ignore */ }
}

/* ─────────────────────────── 1) 记忆卫生 ─────────────────────────── */

test('偏好卫生：图片描述/一次性状态/互动记录/助手自己的事不进偏好，耐久事实保留', () => {
  const card = personCard.newCard({ chatId: 'c', uid: 'u1', name: '小海' });
  const junk = [
    '是一个图片查看界面的截图',
    'shicm 当时正在吃炒饭',
    'shicm 说自己正躺着休息',
    'shicm 计划晚上 6 点出去吃烤肉',
    'shicm 问过鲸鲸吃没吃饭',
    'shicm 注意到鲸鲸最近没在 B 站发内容',
    '鲸鲸最近在忙第 1 集，整理镜头顺序',
  ];
  for (const text of junk) {
    const r = extractor.applyFacts(card, [{ text, confidence: 0.9 }], { chatId: 'c', now: NOW });
    assert.equal(r.length, 0, '不该写入：' + text);
  }
  const ok = extractor.applyFacts(card, [
    { text: 'shicm 说自己天天熬夜', confidence: 0.9 },
    { text: 'shicm 给鲸鲸安排的工作是「AI短剧创作者」', confidence: 0.85 },
    { text: 'shicm 说自己好久没玩游戏了，目前只看不玩', confidence: 0.85 },
  ], { chatId: 'c', now: NOW });
  assert.equal(ok.length, 3, '耐久事实要写入');
  const texts = personCard.activePreferences(card).map((p) => p.text);
  assert.ok(texts.includes('shicm 说自己天天熬夜'));
  assert.ok(!texts.some((t) => t.includes('截图')), '图片描述不能进偏好');
});

test('人物卡展示：垃圾偏好不出现；手动「记住」的 pinned 排最前且不被淘汰', () => {
  const card = personCard.newCard({ chatId: 'c', uid: 'u1', name: '小海' });
  personCard.addPreference(card, { text: '是一个图片查看界面的截图', confidence: 1 }, { chatId: 'c', now: NOW });
  personCard.addPreference(card, { text: 'shicm 当时正在吃炒饭', confidence: 0.9 }, { chatId: 'c', now: NOW });
  personCard.addPreference(card, { text: 'shicm 说自己天天熬夜', confidence: 0.9 }, { chatId: 'c', now: NOW });
  personCard.addPreference(card, { text: '我最喜欢的水果是芒果', confidence: 1, pinned: true, explicit: true }, { chatId: 'c', now: NOW });
  // 灌满容量：pinned 不能被淘汰
  for (let i = 0; i < 40; i += 1) {
    personCard.addPreference(card, { text: `耐久偏好第${i}条：每天散步半小时`, confidence: 0.8 }, { chatId: 'c', now: NOW + i });
  }
  const active = personCard.activePreferences(card);
  assert.ok(active.some((p) => p.pinned && p.text === '我最喜欢的水果是芒果'), 'pinned 不能被淘汰');
  assert.ok(active.length <= LIMITS.maxPreferencesPerPerson, '非 pinned 仍受容量限制');
  const block = format.buildMemoryBlock({ card, events: [], budget: 1400, caps: { traits: 12, prefs: 24, threads: 4, events: 10 } });
  assert.ok(!block.includes('图片查看界面'), '图片描述不该出现');
  assert.ok(!block.includes('当时正在吃炒饭'), '一次性状态不该出现');
  assert.ok(block.includes('我最喜欢的水果是芒果'), 'pinned 要展示');
  const prefsLine = block.split('\n').find((l) => l.startsWith('- 偏好：')) || '';
  assert.ok(prefsLine.indexOf('我最喜欢的水果是芒果') < prefsLine.indexOf('shicm 说自己天天熬夜'), 'pinned 排最前');
});

test('性格去重：同义重复只留一条，不同性格保留', () => {
  const card = personCard.newCard({ chatId: 'c', uid: 'u1', name: '小海' });
  const add = (text, confidence) => personCard.addTrait(card, { text, confidence, evidence: ['m1', 'm2'] }, { chatId: 'c', now: NOW });
  add('说话带语气词和颜文字，风格活泼卖萌', 0.8);
  add('说话爱用颜文字、语气软萌爱催人', 0.8);
  add('说话带颜文字，语气活泼', 0.75);
  add('嘴硬心软', 0.9);
  add('爱用表情包接话，几乎不发表情包以外的内容', 0.9);
  add('擅长接梗吐槽，对每张表情包都给出俏皮解读', 0.85);
  const block = format.buildMemoryBlock({ card, events: [], budget: 1400, caps: { traits: 12, prefs: 10, threads: 4, events: 10 } });
  const shown = ['说话带语气词和颜文字', '说话爱用颜文字、语气软萌', '说话带颜文字，语气活泼'].filter((t) => block.includes(t));
  assert.equal(shown.length, 1, '颜文字三条同义只留一条：' + shown.join(' / '));
  assert.ok(block.includes('嘴硬心软'));
  assert.ok(block.includes('爱用表情包接话'), '表情包两条不同角度都保留');
});

test('episode 档案回填：老数据从事件反推并落盘，重启不重复、被忘掉的不补', async () => {
  const dir = tmpDir('whale-backfill-');
  const key = 'wechat:u:xiaohai';
  let store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '周末想去爬山看日出', ts: NOW - 30 * DAY });
  const chat = store.chatStore.chats.get(key);
  chat.meta.episode = null;
  const card = store.chatStore.ensurePerson(chat, 'u1', '小海');
  personCard.addEvent(card, {
    id: 'evt_ep_20261110_03_abc123', date: '2026-11-10', title: '约周末爬山看日出',
    summary: '小海说周末想去爬山看日出，还没定去哪座山', keywords: ['爬山', '日出'], participants: ['u1'],
    importance: 0.7, confidence: 0.8, source: { chatId: key, messageIds: ['m1'] },
  }, { chatId: key, now: NOW - 30 * DAY });
  personCard.addEvent(card, {
    id: 'evt_ep_20261111_04_def456', date: '2026-11-11', title: '聊芒果',
    summary: '小海说最喜欢芒果', keywords: ['芒果'], participants: ['u1'],
    importance: 0.6, confidence: 0.8, source: { chatId: key, messageIds: ['m2'] },
  }, { chatId: key, now: NOW - 29 * DAY });
  chat.meta.forgotten = [{ text: '芒果', terms: ['芒果'], at: NOW - 1000 }];
  store.chatStore.saveCard(chat, card);
  store.chatStore.saveMeta(chat, { immediate: true });
  store.close();

  const store2 = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  const chat2 = store2.chatStore.chats.get(key);
  assert.equal(chat2.episodes.length, 0, '回填前没有档案');
  const r = await store2.startupRecovery({ llm: null });
  assert.ok(r.episodesBackfilled >= 1, '应回填老 episode：' + JSON.stringify(r));
  assert.equal(chat2.episodes.length, 1, '只回填没被忘掉的那条');
  assert.equal(chat2.episodes[0].title, '约周末爬山看日出');
  assert.equal(chat2.episodes[0].derived, true);
  assert.ok(fs.existsSync(path.join(chat2.dir, 'episodes.jsonl')));
  const pv = store2.recallPreview({ key, query: '你还记得我周末要去干嘛吗', now: NOW });
  assert.ok(pv.episodes.some((e) => /爬山/.test(e.title)), '回填后可按话题翻到');
  // 再跑一次：不重复追加
  const r2 = await store2.startupRecovery({ llm: null });
  assert.equal(r2.episodesBackfilled, 0);
  assert.equal(chat2.episodes.length, 1);
  store2.close();
  cleanup(dir);
});

/* ─────────────────────────── 2) 忘掉闭环 ─────────────────────────── */

function seedForgetStore(store, key) {
  const old = NOW - 40 * DAY;
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我最喜欢的水果是芒果，每天都要吃', ts: old });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '芒果好吃，不过别吃太多', ts: old + 1000 });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只橘猫叫团子，特别能吃', ts: old + 2000 });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '团子这名字可爱', ts: old + 3000 });
  const chat = store.chatStore.chats.get(key);
  const covered = chat.messages[chat.messages.length - 1].seq;
  const sumText = '小海最喜欢的水果是芒果。小海养了一只橘猫叫团子。';
  chat.summary.segments = [{ text: sumText, tokens: 40, fromSeq: 1, toSeq: covered, at: old }];
  chat.summary.text = sumText;
  chat.summary.tokens = 40;
  chat.summary.coveredThroughSeq = covered;
  chat.meta.episode = null; // 旧 episode 不在这里自动关闭，免得覆盖手工设置的摘要
  store.chatStore.saveSummary(chat);
  store.chatStore.saveMeta(chat, { immediate: true });
  const card = store.chatStore.ensurePerson(chat, 'u1', '小海');
  personCard.addPreference(card, { text: '我最喜欢的水果是芒果', confidence: 0.95, pinned: true, explicit: true }, { chatId: key, now: old });
  personCard.addPreference(card, { text: 'shicm 说自己天天熬夜', confidence: 0.9 }, { chatId: key, now: old });
  personCard.addEvent(card, {
    id: 'evt_ep_20261201_01_abc123', date: '2026-12-01', title: '聊芒果和水果',
    summary: '小海说最喜欢的水果是芒果，每天都要吃', keywords: ['芒果', '水果'], participants: ['u1'],
    importance: 0.6, confidence: 0.8, source: { chatId: key, messageIds: ['m1'] },
  }, { chatId: key, now: old });
  personCard.addEvent(card, {
    id: 'evt_ep_20261202_02_def456', date: '2026-12-02', title: '养猫日常',
    summary: '小海养了一只橘猫叫团子', keywords: ['橘猫', '团子'], participants: ['u1'],
    importance: 0.6, confidence: 0.8, source: { chatId: key, messageIds: ['m2'] },
  }, { chatId: key, now: old });
  store.chatStore.saveCard(chat, card);
  store.chatStore.appendEpisode(chat, {
    id: 'ep_20261201_01', date: '2026-12-01', title: '聊芒果和水果',
    summary: '小海最喜欢的水果是芒果，每天都要吃', keywords: ['芒果', '水果'], participants: ['u1'], at: old,
  });
  store.chatStore.appendEpisode(chat, {
    id: 'ep_20261202_02', date: '2026-12-02', title: '养猫日常',
    summary: '小海养了一只橘猫叫团子', keywords: ['橘猫', '团子'], participants: ['u1'], at: old + 1000,
  });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '你还记得我最喜欢吃什么水果吗', ts: NOW });
}

test('忘掉：人物卡 + 原文 + episode + 事件 + 摘要一起屏蔽；其他话题不受影响', () => {
  const dir = tmpDir('whale-forget2-');
  const key = 'wechat:u:xiaohai';
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  seedForgetStore(store, key);
  // 忘掉之前：能翻到芒果，摘要/事件/档案里也有
  let ctx = store.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我芒果的事吗', now: NOW });
  assert.match(ctx.recallBlock, /芒果/);
  assert.match(ctx.summary, /芒果/);
  assert.ok(ctx.events.some((e) => /芒果/.test(e.title)));
  const pvBefore = store.recallPreview({ key, query: '你还记得我芒果的事吗', now: NOW });
  assert.ok(pvBefore.episodes.some((e) => /芒果/.test(e.title)));

  const r = store.removeNote(key, 'u1', '芒果');
  assert.ok(r.cardRemoved >= 1, '人物卡偏好/事件要删');
  assert.ok(r.rawMatches >= 1, '原文命中要计数');
  assert.ok(r.episodeMatches >= 1, 'episode 命中要计数');
  const chat = store.chatStore.chats.get(key);
  assert.ok(chat.meta.forgotten.some((e) => /芒果/.test(e.text) && e.terms.includes('芒果')), '要立墓碑');
  assert.ok(chat.meta.forgotten.some((e) => e.terms.includes('芒果')));

  // 忘掉之后：原文/episode/事件/摘要都不再出现芒果
  ctx = store.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我芒果的事吗', now: NOW });
  assert.doesNotMatch(ctx.recallBlock || '', /芒果/);
  assert.doesNotMatch(ctx.block || '', /芒果/);
  assert.doesNotMatch(ctx.summary || '', /芒果/);
  assert.ok(!ctx.events.some((e) => /芒果/.test([e.title, e.summary, ...(e.keywords || [])].join(' '))), '事件也不能带出芒果');
  const pv = store.recallPreview({ key, query: '你还记得我芒果的事吗', now: NOW });
  assert.ok(!pv.episodes.some((e) => /芒果/.test(e.title + e.summary)));
  assert.ok(!pv.messages.some((m) => /芒果/.test(m.text)), '原文回忆不能带出芒果');
  assert.equal(pv.forgotten, 1);

  // 别的（没被忘掉的）话题照常：猫/团子还能翻到，摘要里另一句还在
  const ctxCat = store.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我那只猫叫什么吗', now: NOW });
  assert.match(ctxCat.recallBlock, /团子/);
  assert.match(ctx.summary, /橘猫叫团子/);

  // 落盘：重启后墓碑还在、依然屏蔽
  store.close();
  const store2 = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  const chat2 = store2.chatStore.chats.get(key);
  assert.ok(chat2.meta.forgotten.some((e) => e.terms.includes('芒果')), '墓碑要持久化');
  const ctx2 = store2.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我芒果的事吗', now: NOW });
  assert.doesNotMatch(ctx2.recallBlock || '', /芒果/);
  assert.doesNotMatch(ctx2.summary || '', /芒果/);
  // 重新「记住」：解除墓碑，旧原文重新可翻，且偏好置顶
  store2.addNote(key, 'u1', '我最喜欢的水果是芒果', { pinned: true, explicit: true });
  assert.equal(store2.chatStore.chats.get(key).meta.forgotten.length, 0, '重新记住要解除墓碑');
  const ctx3 = store2.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我芒果的事吗', now: NOW });
  assert.match(ctx3.recallBlock, /芒果/);
  assert.match(ctx3.block, /我最喜欢的水果是芒果/);
  const prefsLine = (ctx3.block || '').split('\n').find((l) => l.startsWith('- 偏好：')) || '';
  assert.ok(prefsLine.startsWith('- 偏好：我最喜欢的水果是芒果'), 'pinned 偏好排最前：' + prefsLine.slice(0, 60));
  store2.close();
  cleanup(dir);
});

test('忘掉只影响当前 chat；raw-only 话题也能忘掉', () => {
  const dir = tmpDir('whale-forget3-');
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  const keyA = 'wechat:u:a';
  const keyB = 'wechat:u:b';
  for (const [key, name] of [[keyA, '小海'], [keyB, '阿明']]) {
    store.appendMessage(key, { role: 'user', name, uid: 'u1', text: '我最喜欢的水果是芒果，每天都要吃', ts: NOW - 30 * DAY });
    store.appendMessage(key, { role: 'user', name, uid: 'u1', text: '我最近在学吉他', ts: NOW - 29 * DAY });
    const chat = store.chatStore.chats.get(key);
    chat.summary.coveredThroughSeq = chat.messages[chat.messages.length - 1].seq;
    chat.meta.episode = null;
    store.chatStore.saveSummary(chat);
    store.chatStore.saveMeta(chat, { immediate: true });
    store.appendMessage(key, { role: 'user', name, uid: 'u1', text: '你还记得我芒果的事吗', ts: NOW });
  }
  // 只忘 A 的芒果；A 的吉他（只存在于原文，没写卡）也能忘
  const r1 = store.removeNote(keyA, 'u1', '芒果');
  assert.equal(r1.cardRemoved, 0, 'A 卡里没有芒果偏好');
  assert.ok(r1.rawMatches >= 1, 'raw-only 也要算忘掉');
  assert.ok(r1.removed >= 1);
  const r2 = store.removeNote(keyA, 'u1', '吉他');
  assert.ok(r2.rawMatches >= 1, 'raw-only 的吉他也能忘掉');
  const ctxA = store.buildContext({ key: keyA, uid: 'u1', name: '小海', query: '你还记得我芒果的事吗', now: NOW });
  assert.doesNotMatch(ctxA.recallBlock || '', /芒果/);
  const ctxA2 = store.buildContext({ key: keyA, uid: 'u1', name: '小海', query: '你还记得我吉他练得怎样吗', now: NOW });
  assert.doesNotMatch(ctxA2.recallBlock || '', /吉他/);
  // B 不受影响
  const ctxB = store.buildContext({ key: keyB, uid: 'u1', name: '阿明', query: '你还记得我芒果的事吗', now: NOW });
  assert.match(ctxB.recallBlock, /芒果/);
  store.close();
  cleanup(dir);
});

test('关闭 episode 时：被忘掉的话题不写回事实/事件/摘要；垃圾偏好也不写', async () => {
  const dir = tmpDir('whale-forget-ep-');
  const key = 'wechat:u:xiaohai';
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我平时喜欢吃芒果，周末还想去爬山', ts: NOW - 3600000 });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '芒果好吃，爬山也不错', ts: NOW - 3500000 });
  const chat = store.chatStore.chats.get(key);
  // 先立墓碑：芒果
  store.rebuild = null;
  chat.meta.forgotten = [{ text: '芒果', terms: ['芒果'], at: NOW - 1000 }];
  store.chatStore.saveMeta(chat, { immediate: true });
  const fakeLlm = {
    isMock: false,
    async complete() {
      return JSON.stringify({
        summary: '小海说最喜欢芒果。小海周末想去爬山看日出。',
        facts: [
          { uid: 'u1', text: '小海最喜欢的水果是芒果', confidence: 0.9 },
          { uid: 'u1', text: '小海周末想去爬山看日出', confidence: 0.85 },
          { uid: 'u1', text: '是一个图片查看界面的截图', confidence: 0.9 },
        ],
        traits: [],
        events: [
          { uid: 'u1', title: '聊芒果', summary: '小海说最喜欢芒果', keywords: ['芒果'], importance: 0.7, confidence: 0.8 },
          { uid: 'u1', title: '约周末爬山', summary: '小海说周末想去爬山看日出', keywords: ['爬山', '日出'], importance: 0.7, confidence: 0.8 },
        ],
        threads: [],
      });
    },
  };
  const r = await store.closeEpisode(key, { llm: fakeLlm, now: NOW, reason: 'manual' });
  assert.equal(r.closed, true);
  const card = store.chatStore.getCard(chat, 'u1');
  const prefTexts = personCard.activePreferences(card).map((p) => p.text);
  const evTexts = personCard.activeEvents(card).map((e) => [e.title, e.summary, ...(e.keywords || [])].join(' '));
  assert.ok(!prefTexts.some((t) => /芒果/.test(t)), '被忘掉的事实不写回：' + prefTexts.join(' | '));
  assert.ok(!prefTexts.some((t) => /图片查看界面/.test(t)), '图片描述不写进偏好');
  assert.ok(prefTexts.some((t) => /爬山/.test(t)), '没被忘掉的事实要写');
  assert.ok(!evTexts.some((t) => /芒果/.test(t)), '被忘掉的事件不写回');
  assert.ok(evTexts.some((t) => /爬山/.test(t)));
  const archive = chat.episodes[chat.episodes.length - 1];
  assert.ok(archive, 'episode 档案要写入');
  assert.doesNotMatch(archive.summary, /芒果/, '档案摘要里被忘掉的句子要删掉');
  assert.match(archive.summary, /爬山/, '其余摘要保留');
  store.close();
  cleanup(dir);
});

/* ─────────────────────────── 3) 查询扩展 ─────────────────────────── */

const PARAPHRASE_FACTS = [
  { text: '我养了一只橘猫叫团子，特别能吃', q: '你还记得我养的那只猫叫什么吗', target: '团子' },
  { text: '我生日是5月20号，别忘了', q: '我是哪天生来着', target: '5月20' },
  { text: '我对花生过敏，吃饼干要看配料表', q: '我吃什么东西会不舒服', target: '花生' },
  { text: '我下个月要去成都出差', q: '我之前说过要去外地办事吗', target: '成都' },
  { text: '我正在准备考研，每天复习到很晚', q: '你还记得我在备考什么吗', target: '考研' },
  { text: '我住在杭州，公司在滨江', q: '你还记得我上班的地方在哪吗', target: '公司' },
  { text: '我在学吉他，刚学会一首歌', q: '我最近在练什么乐器来着', target: '吉他' },
  { text: '我周末答应了陪朋友去医院复查', q: '我之前约了谁见面来着', target: '医院' },
  { text: '我最喜欢的水果是芒果', q: '我平时爱吃点什么来着', target: '芒果' },
  { text: '我妹妹今年考上了大学', q: '我家里人升学的事我还记得', target: '妹妹' },
  { text: '我每天早上都要喝一杯冰美式', q: '你还记得我爱喝什么吗', target: '冰美式' },
  { text: '我养了一只玄凤鹦鹉叫啾啾', q: '你还记得我那只宠物叫什么吗', target: '啾啾' },
  { text: '我周末喜欢去爬山锻炼', q: '我平时做什么运动来着', target: '爬山' },
];

function paraphraseChat() {
  const msgs = [];
  let seq = 1;
  const base = NOW - 60 * DAY;
  for (const f of PARAPHRASE_FACTS) {
    msgs.push({ seq: seq++, role: 'user', name: '小海', text: f.text, ts: base + seq * 3 * DAY });
    msgs.push({ seq: seq++, role: 'assistant', name: '鲸鲸', text: '嗯嗯，记住啦', ts: base + seq * 3 * DAY + 1000 });
  }
  return plainChat(msgs);
}

test('换说法评估：词典扩词把 13 个换说法问法翻出来（recall@3 ≥ 80%，实际应 100%）', () => {
  const chat = paraphraseChat();
  let hit = 0;
  const misses = [];
  for (const f of PARAPHRASE_FACTS) {
    const out = recall.buildRecallBlock({ chat, query: f.q, now: NOW, budgetTokens: 1800, excludeSeqs: new Set() });
    // 目标要在回忆块里；且只算“真实翻到的原文/episode”，不能靠把整段都塞进来
    const got = out.block.includes(f.target);
    if (got) hit += 1; else misses.push(`${f.q} → 没翻到「${f.target}」（block: ${out.block.slice(0, 80) || '空'}）`);
  }
  const rate = hit / PARAPHRASE_FACTS.length;
  console.log(`  换说法 recall@3：${hit}/${PARAPHRASE_FACTS.length} = ${(rate * 100).toFixed(0)}%`);
  assert.ok(rate >= 0.8, `换说法 recall@3 ${(rate * 100).toFixed(0)}% < 80%：\n${misses.join('\n')}`);
});

test('换说法评估：老逻辑（不扩词）明显更差，扩词确实有增益', () => {
  const chat = paraphraseChat();
  let baseHit = 0;
  for (const f of PARAPHRASE_FACTS) {
    const a = recall.analyzeQuery(f.q);
    const msgs = recall.recallMessages(chat, { query: f.q, analysis: a, now: NOW, force: a.force });
    const eps = recall.recallEpisodes(chat, { analysis: a, now: NOW, force: a.force });
    const all = [...eps.map((e) => e.title + ' ' + e.summary), ...msgs.map((m) => m.text)].join('\n');
    if (all.includes(f.target)) baseHit += 1;
  }
  console.log(`  不扩词基线 recall@3：${baseHit}/${PARAPHRASE_FACTS.length}`);
  assert.ok(baseHit < 8, '基线不应太高，否则这个评估集没意义');
});

test('最近话题兜底：「你还记得吗」借最近两句的话题找回更早原文；没话题不硬翻', () => {
  const chat = plainChat([
    { seq: 1, role: 'user', text: '我养了一只橘猫叫团子，特别能吃', ts: NOW - 20 * DAY },
    { seq: 2, role: 'assistant', text: '团子这名字可爱', ts: NOW - 20 * DAY + 1000 },
    { seq: 5, role: 'user', text: '我刚又刷到一只橘猫', ts: NOW - 60000 },
    { seq: 6, role: 'assistant', text: '怎么又是橘猫', ts: NOW - 50000 },
  ]);
  const out = recall.buildRecallBlock({
    chat, query: '你还记得吗', recentTexts: ['我刚又刷到一只橘猫'],
    excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800,
  });
  assert.match(out.block, /团子/, '借最近话题翻到旧原文');
  assert.equal(out.analysis.fromRecent, true);
  // 没话题：给点最近闲聊但 query 没话题 → 不乱翻
  const out2 = recall.buildRecallBlock({ chat, query: '你还记得吗', recentTexts: [], excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800 });
  assert.equal(out2.block, '', '没有话题就不硬翻');
  // 纯寒暄仍然跳过
  const out3 = recall.buildRecallBlock({ chat, query: '今天好累啊', recentTexts: ['我刚又刷到一只橘猫'], excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800 });
  assert.equal(out3.block, '');
});

test('LLM 扩词：换说法命中、缓存、超时/非 JSON 回退；mock 不调用', async () => {
  recall._clearExpansionCache();
  const chat = plainChat([
    { seq: 1, role: 'user', text: '我养了一只叫团子的小宠物，特别能吃', ts: NOW - 30 * DAY },
    { seq: 2, role: 'assistant', text: '团子这名字可爱', ts: NOW - 30 * DAY + 1000 },
  ]);
  const query = '你还记得我那只会掉毛的小家伙吗';
  // 词典对这句没有可用词条
  assert.equal(recall.lexiconExpansions(query).length, 0, '这句不该被词典命中，才测得到 LLM');
  // 不扩词：翻不到团子
  const base = recall.buildRecallBlock({ chat, query, now: NOW, budgetTokens: 800 });
  assert.equal(base.block, '');
  // LLM 扩词
  const calls = [];
  const llm = {
    isMock: false,
    async complete(args) {
      calls.push(args);
      return '["掉毛","宠物","团子"]';
    },
  };
  const exp = await recall.expandQuery({ llm, chatId: 'c', query, recentTexts: [] });
  assert.equal(exp.llm, true);
  assert.equal(exp.source, 'llm');
  assert.ok(exp.terms.includes('团子'));
  assert.match(String(calls[0].turns[0].content), /掉毛的小家伙/);
  assert.ok(String(calls[0].system).includes('长期记忆检索'), '扩词用的应是专门的小提示词');
  const hit = recall.buildRecallBlock({ chat, query, now: NOW, budgetTokens: 800, expansions: exp });
  assert.match(hit.block, /团子/, 'LLM 扩词后要能翻到');
  assert.equal(hit.analysis.expansionSource, 'llm');
  // 缓存：同一句话第二次不再调模型
  const exp2 = await recall.expandQuery({ llm, chatId: 'c', query, recentTexts: [] });
  assert.equal(exp2.cached, true);
  assert.equal(calls.length, 1, '第二次应命中缓存');
  assert.ok(exp2.terms.includes('团子'));
  // 非 JSON：静默回退词典（没词典 → 空），不抛
  const bad = await recall.expandQuery({ llm: { isMock: false, async complete() { return '我不知道'; } }, chatId: 'c', query: '还记得那只掉毛的小家伙吗' });
  assert.equal(bad.llm, false);
  assert.equal(bad.error, 'empty');
  // 超时：很快返回、不挂住
  const t0 = Date.now();
  const slow = await recall.expandQuery({
    llm: { isMock: false, complete: () => new Promise(() => {}) }, chatId: 'c', query: '还记得那只掉毛的小家伙吗', timeoutMs: 300,
  });
  assert.ok(Date.now() - t0 < 2000, '超时要能及时放弃');
  assert.equal(slow.timeout, true);
  assert.equal(slow.terms.length, 0);
  // mock 不调用
  let mockCalled = false;
  const mock = await recall.expandQuery({ llm: { isMock: true, async complete() { mockCalled = true; return '["团子"]'; } }, chatId: 'c', query: '还记得吗' });
  assert.equal(mockCalled, false);
  assert.equal(mock.llm, false);
});

test('扩词不误伤：没聊过的生日不会翻出“聊日期”；狗讲台词不会翻出猫', () => {
  const chat = plainChat([
    { seq: 1, role: 'user', text: '今天几号来着，明天有什么安排', ts: NOW - 20 * DAY },
    { seq: 2, role: 'user', text: '我养了一只橘猫叫团子', ts: NOW - 19 * DAY },
    { seq: 3, role: 'user', text: '今天上班好累啊', ts: NOW - 18 * DAY },
    { seq: 4, role: 'user', text: '晚上吃了炒饭', ts: NOW - 17 * DAY },
    { seq: 5, role: 'user', text: '上次说的那只狗讲台词的事，它好像真听懂了', ts: NOW - 16 * DAY },
  ]);
  const b = recall.buildRecallBlock({ chat, query: '你还记得我生日是哪天吗', now: NOW, budgetTokens: 800 });
  assert.equal(b.block, '', '没聊过生日就应为空，不能被“日期”带出旧消息：' + b.block.slice(0, 120));
  const dog = recall.buildRecallBlock({ chat, query: '我上次说的那个狗讲台词的事', now: NOW, budgetTokens: 800 });
  assert.match(dog.block, /听懂了|讲台词/, '应该翻到狗讲台词的那条');
  assert.doesNotMatch(dog.block, /团子|橘猫/, '不能把猫的事翻出来');
  // “忌口”不能把“头疼/生病”的旧话翻出来（健康词分两套：过敏/忌口 vs 生病/医院）
  const sickChat = plainChat([
    { seq: 1, role: 'user', text: '今天剪片子剪得我头疼', ts: NOW - 10 * DAY },
    { seq: 2, role: 'assistant', text: '那早点休息', ts: NOW - 10 * DAY + 1000 },
  ]);
  const diet = recall.buildRecallBlock({ chat: sickChat, query: '你还记得我有什么忌口吗', now: NOW, budgetTokens: 800 });
  assert.equal(diet.block, '', '忌口不该翻出头疼：' + diet.block.slice(0, 100));
});

test('Store 扩词接线：expandRecallQuery + buildContext 注入 + 预览接口同款', async () => {
  recall._clearExpansionCache();
  const dir = tmpDir('whale-expand-store-');
  const key = 'wechat:u:xiaohai';
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只叫团子的小宠物，特别能吃', ts: NOW - 30 * DAY });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '团子这名字可爱', ts: NOW - 30 * DAY + 1000 });
  const chat = store.chatStore.chats.get(key);
  chat.summary.coveredThroughSeq = chat.messages[chat.messages.length - 1].seq;
  chat.meta.episode = null;
  store.chatStore.saveSummary(chat);
  store.chatStore.saveMeta(chat, { immediate: true });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '你还记得我那只会掉毛的小家伙吗', ts: NOW });
  const query = '你还记得我那只会掉毛的小家伙吗';
  store.llm = { isMock: false, async complete() { return '["掉毛","宠物","团子"]'; } };
  const exp = await store.expandRecallQuery({ key, query });
  assert.ok(exp && exp.terms.includes('团子'));
  const ctx = store.buildContext({ key, uid: 'u1', name: '小海', query, now: NOW, recallExpansions: exp });
  assert.match(ctx.recallBlock, /团子/);
  assert.ok(ctx.recallInfo.expansion.includes('团子'));
  assert.equal(ctx.recallInfo.expansionSource, 'llm');
  const pv = store.recallPreview({ key, query, now: NOW, expansions: exp });
  assert.match(pv.block, /团子/);
  assert.ok(pv.analysis.expansion.includes('团子'));
  // mock llm → 不扩词
  store.llm = { isMock: true, async complete() { return '["团子"]'; } };
  assert.equal(await store.expandRecallQuery({ key, query }), null);
  store.close();
  cleanup(dir);
});

test('聊天端到端：recallExpand 开启时换说法能注入旧事；关闭时不调扩词模型', async (t) => {
  recall._clearExpansionCache();
  const dir = tmpDir('whale-expand-bot-');
  const mk = async (recallExpand, sub) => {
    const rootDir = path.join(dir, sub);
    fs.mkdirSync(rootDir, { recursive: true });
    const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    config.paths = { ...(config.paths || {}), root: rootDir, dataDir: path.join(rootDir, 'data') };
    config.links.enabled = false;
    config.features.relations = false;
    config.memory.recallExpand = recallExpand;
    const store = new Store({
      file: path.join(rootDir, 'data', 'store.json'), dir: path.join(rootDir, 'data', 'memory'),
      limits: { ...config.memory, relationsEnabled: false }, logger: null,
    });
    const key = 'wechat:u:wxid_xiaohai';
    if (!store.chatStore.chats.has(key)) {
      store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只叫团子的小宠物，特别能吃', ts: NOW - 30 * DAY });
      store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '团子这名字可爱', ts: NOW - 30 * DAY + 1000 });
      const chat = store.chatStore.chats.get(key);
      chat.summary.coveredThroughSeq = chat.messages[chat.messages.length - 1].seq;
      chat.meta.episode = null;
      store.chatStore.saveSummary(chat);
      store.chatStore.saveMeta(chat, { immediate: true });
    }
    const seen = { expansion: 0, reply: '', router: 0 };
    const llm = {
      isMock: false, model: 'deepseek-flash', canNativeSearch: () => true,
      async complete(args) {
        const system = String(args.system || '');
        const turns = (args.turns || []).map((x) => (x && x.content) || '').join('\n');
        if (system.includes('长期记忆检索')) { seen.expansion += 1; return '["掉毛","宠物","团子"]'; }
        if (turns.includes('这句话：')) { seen.router += 1; return '{"need":false}'; }
        seen.reply = `${system}\n${turns}`;
        return '记得呀，是团子。';
      },
    };
    store.llm = llm; // app.js 启动时把 runtime.llm 挂到 store 上；扩词用的就是它
    const bot = new Bot({ config, store, llm, logger: null, mockChunkDelayMs: 0 });
    return { bot, store, seen, key };
  };
  t.after(() => cleanup(dir));
  const on = await mk(true, 'on');
  const msg = (text) => ({ platform: 'wechat', chatId: 'wxid_xiaohai', chatType: 'private', senderId: 'u1', senderName: '小海', text });
  const out = await on.bot.handle(msg('你还记得我那只会掉毛的小家伙吗'));
  assert.equal(out.action, 'reply');
  assert.ok(on.seen.expansion >= 1, '开启时要调一次扩词模型');
  assert.match(on.seen.reply, /更早以前聊过的/);
  assert.match(on.seen.reply, /团子/);
  on.store.close();

  // 同一份记忆，关掉 recallExpand：不调扩词模型，也不注入旧事
  recall._clearExpansionCache();
  const off = await mk(false, 'off');
  const out2 = await off.bot.handle(msg('你还记得我那只会掉毛的小家伙吗'));
  assert.equal(out2.action, 'reply');
  assert.equal(off.seen.expansion, 0, '关闭时不能调扩词模型');
  assert.doesNotMatch(off.seen.reply, /更早以前聊过的/, '关闭时不能注入回忆块');
  // 注意：旧原文仍可能作为“说话示例”出现在 prompt 里（和回忆块无关），所以这里只断言没有回忆块 / 没调扩词。
  off.store.close();
});
