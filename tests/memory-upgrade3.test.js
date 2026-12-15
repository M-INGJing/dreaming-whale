'use strict';

/**
 * 长期记忆第三轮：
 *   1) 多话题复合问句：拆成子话题各自检索、各留配额、合并去重；
 *   2) 时间意图：上次/最近/今天 vs 很早以前/第一次/去年 → 新旧偏好；
 *   3) 忘掉更精确：谓词感知（“我喜欢芒果”不误伤“芒果过敏”）；话题词封杀仍保留；
 *   4) Store 透传：preview/context 带 multiTopic/temporal。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recall = require('../src/memory/recall');
const personCard = require('../src/memory/personCard');
const { Store } = require('../src/memory/store');

const DAY = 86400000;
const NOW = Date.parse('2026-12-16T10:00:00+08:00');

function plainChat(messages = [], episodes = []) {
  return {
    chatId: 'wechat:u:test',
    messages: messages.map((m, i) => ({
      id: m.id || `msg_${i + 1}`, seq: m.seq || i + 1, role: m.role || 'user',
      name: m.name || '小海', uid: 'u1', text: m.text, ts: m.ts || (NOW - (messages.length - i) * 60000),
    })),
    episodes,
    people: new Map(),
    meta: { episode: null, forgotten: [] },
  };
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch { /* ignore */ }
}

/* ─────────────────────── 1) 多话题复合问句 ─────────────────────── */

function multiTopicChat() {
  const facts = [
    '我养了一只橘猫叫团子，特别能吃',
    '我最喜欢的水果是芒果',
    '我生日是5月20号，别忘了',
    '我下个月要去成都出差',
  ];
  const msgs = [];
  let seq = 1;
  const base = NOW - 60 * DAY;
  for (const t of facts) {
    msgs.push({ seq: seq++, role: 'user', text: t, ts: base + seq * 3 * DAY });
    msgs.push({ seq: seq++, role: 'assistant', text: '嗯嗯，记住啦', ts: base + seq * 3 * DAY + 1000 });
  }
  return plainChat(msgs);
}

test('多话题复合问句：猫/吃/生日三件事都能翻到（不再只翻到其中两件）', () => {
  const chat = multiTopicChat();
  for (const q of ['你还记得我养了什么猫，喜欢吃什么，生日是哪天吗', '你还记得我养了什么猫、喜欢吃什么、生日是哪天吗']) {
    const out = recall.buildRecallBlock({ chat, query: q, now: NOW, budgetTokens: 1800, excludeSeqs: new Set() });
    assert.equal(out.analysis.multiTopic.length, 3, '应拆成 3 个话题：' + q);
    assert.match(out.block, /团子/, '猫的话题要翻到：' + q);
    assert.match(out.block, /芒果/, '吃的话题要翻到：' + q);
    assert.match(out.block, /5月20/, '生日的话题要翻到：' + q);
    assert.ok(out.tokens <= 1800, '不能超预算：' + out.tokens);
  }
  // 单话题（带“别忘了”尾巴）不拆
  const single = recall.buildRecallBlock({ chat, query: '我生日是5月20号，别忘了', now: NOW, budgetTokens: 800 });
  assert.equal(single.analysis.multiTopic.length, 0, '单话题不拆');
  assert.match(single.block, /5月20/);
  // 小预算：能截断但不超预算、不报错
  const tight = recall.buildRecallBlock({ chat, query: '你还记得我养了什么猫，喜欢吃什么，生日是哪天吗', now: NOW, budgetTokens: 120 });
  assert.ok(tight.tokens <= 120, '小预算也要守住：' + tight.tokens);
  assert.ok(tight.block.length > 0 || tight.tokens === 0);
});

test('多话题 + LLM 扩词：其他子话题的扩词不把本话题挤出 top2（猫的旧原文仍在）', () => {
  const msgs = [
    { text: '我养了一只橘猫叫团子，特别能吃', ts: NOW - 50 * DAY },
    { text: '邻居家的橘猫总来蹭饭', ts: NOW - 49 * DAY },
    { text: '我最喜欢吃芒果', ts: NOW - 48 * DAY },
    { text: '我每天都要喝冰美式', ts: NOW - 47 * DAY },
    { text: '我生日是5月20号', ts: NOW - 46 * DAY },
  ].map((m, i) => ({ seq: i + 1, role: 'user', name: '小海', text: m.text, ts: m.ts }));
  const chat = plainChat(msgs);
  const expansions = {
    terms: ['猫', '橘猫', '宠物', '芒果', '口味', '番茄', '生日', '5月20', '出生', '冰美式'],
    source: 'llm', llm: true,
  };
  const out = recall.buildRecallBlock({
    chat, query: '你还记得我养了什么猫、喜欢吃什么、生日是哪天吗', now: NOW, budgetTokens: 1800, excludeSeqs: new Set(), expansions,
  });
  assert.equal(out.analysis.multiTopic.length, 3);
  assert.equal(out.analysis.expansionSource, 'llm');
  assert.match(out.block, /团子/, '猫的旧原文不能被其他话题的扩词挤掉');
  assert.match(out.block, /蹭饭/, '猫的第二条也在');
  assert.match(out.block, /芒果/, '吃的话题');
  assert.match(out.block, /5月20/, '生日的话题');
});

test('splitQueryParts：只拆有实词的子话题；寒暄/纯尾巴不拆', () => {
  assert.equal(recall.splitQueryParts('你还记得我养了什么猫，喜欢吃什么，生日是哪天吗').length, 3);
  assert.equal(recall.splitQueryParts('你还记得吗').length, 0);
  assert.equal(recall.splitQueryParts('我生日是5月20号，别忘了').length, 0);
  assert.equal(recall.splitQueryParts('今天好累啊，晚安').length, 0);
  assert.equal(recall.splitQueryParts('我养了猫，还有一只鹦鹉').length, 2);
});

/* ─────────────────────── 2) 时间意图 ─────────────────────── */

function temporalChat() {
  return plainChat([
    { text: '我上次说想去爬山看日出，结果下雨没去成', ts: NOW - 300 * DAY },
    { text: '可惜了，下次再去', ts: NOW - 300 * DAY + 1000 },
    { text: '我这周末又想去爬山看日出，天气预报说晴', ts: NOW - 3 * DAY },
    { text: '这次应该能成', ts: NOW - 3 * DAY + 1000 },
  ]);
}

test('时间意图：很早以前/第一次 → 旧记录；上次/最近 → 新记录；之前走默认偏新', () => {
  const chat = temporalChat();
  const old1 = recall.buildRecallBlock({ chat, query: '我很早以前说爬山看日出的事', now: NOW, budgetTokens: 900 });
  assert.equal(old1.analysis.temporal, 'old');
  assert.match(old1.block, /没去成/, '旧记录要翻出来');
  assert.doesNotMatch(old1.block, /天气预报/, '不该翻到最近那条');

  const old2 = recall.buildRecallBlock({ chat, query: '我第一次说爬山看日出的事', now: NOW, budgetTokens: 900 });
  assert.equal(old2.analysis.temporal, 'old');
  assert.match(old2.block, /没去成/);
  assert.doesNotMatch(old2.block, /天气预报/);

  const recent = recall.buildRecallBlock({ chat, query: '我上次说爬山看日出的事', now: NOW, budgetTokens: 900 });
  assert.equal(recent.analysis.temporal, 'recent');
  assert.match(recent.block, /天气预报/);
  assert.doesNotMatch(recent.block, /没去成/);

  const recent2 = recall.buildRecallBlock({ chat, query: '我最近说爬山看日出的事', now: NOW, budgetTokens: 900 });
  assert.equal(recent2.analysis.temporal, 'recent');
  assert.match(recent2.block, /天气预报/);

  // 没时间词（“之前”）走默认 30 天半衰期 → 偏新
  const any = recall.buildRecallBlock({ chat, query: '我之前说爬山看日出的事', now: NOW, budgetTokens: 900 });
  assert.equal(any.analysis.temporal, 'any');
  assert.match(any.block, /天气预报/);
});

test('时间意图（episode 档案）：很早以前翻旧档案，上次翻新档案', () => {
  const chat = plainChat([], [
    { id: 'ep_old', date: '2026-02-01', title: '爬山看日出', summary: '那次下雨没去成，只好改天', keywords: ['爬山', '日出'], at: NOW - 300 * DAY },
    { id: 'ep_new', date: '2026-12-13', title: '爬山看日出', summary: '这周末天气预报说晴，应该能成', keywords: ['爬山', '日出'], at: NOW - 3 * DAY },
  ]);
  const old = recall.buildRecallBlock({ chat, query: '我很早以前说爬山看日出的事', now: NOW, budgetTokens: 900 });
  assert.match(old.block, /没去成/, '旧档案');
  assert.doesNotMatch(old.block, /天气预报/);
  const recent = recall.buildRecallBlock({ chat, query: '我上次说爬山看日出的事', now: NOW, budgetTokens: 900 });
  assert.match(recent.block, /天气预报/, '新档案');
  assert.doesNotMatch(recent.block, /没去成/);
});

/* ─────────────────────── 3) 谓词感知的忘掉 ─────────────────────── */

function seedMangoStore(store, key) {
  const old = NOW - 40 * DAY;
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我最喜欢的水果是芒果，每天都要吃', ts: old });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我对芒果过敏，吃饼干要看配料表', ts: old + 2000 });
  const chat = store.chatStore.chats.get(key);
  const covered = chat.messages[chat.messages.length - 1].seq;
  const sumText = '小海最喜欢的水果是芒果。小海对芒果过敏。';
  chat.summary.segments = [{ text: sumText, tokens: 30, fromSeq: 1, toSeq: covered, at: old }];
  chat.summary.text = sumText;
  chat.summary.tokens = 30;
  chat.summary.coveredThroughSeq = covered;
  chat.meta.episode = null;
  store.chatStore.saveSummary(chat);
  store.chatStore.saveMeta(chat, { immediate: true });
  const card = store.chatStore.ensurePerson(chat, 'u1', '小海');
  personCard.addPreference(card, { text: '我最喜欢的水果是芒果', confidence: 0.95, pinned: true, explicit: true }, { chatId: key, now: old });
  personCard.addPreference(card, { text: '我对芒果过敏', confidence: 0.9 }, { chatId: key, now: old });
  personCard.addEvent(card, {
    id: 'evt_ep_20261201_01_a', date: '2026-12-01', title: '聊芒果和水果',
    summary: '小海说最喜欢的水果是芒果', keywords: ['芒果', '水果'], participants: ['u1'],
    importance: 0.6, confidence: 0.8, source: { chatId: key, messageIds: ['m1'] },
  }, { chatId: key, now: old });
  personCard.addEvent(card, {
    id: 'evt_ep_20261202_02_b', date: '2026-12-02', title: '芒果过敏',
    summary: '小海对芒果过敏，吃饼干要看配料表', keywords: ['芒果', '过敏'], participants: ['u1'],
    importance: 0.7, confidence: 0.8, source: { chatId: key, messageIds: ['m2'] },
  }, { chatId: key, now: old });
  store.chatStore.saveCard(chat, card);
  store.chatStore.appendEpisode(chat, { id: 'ep_20261201_01', date: '2026-12-01', title: '聊芒果和水果', summary: '小海最喜欢的水果是芒果', keywords: ['芒果', '水果'], participants: ['u1'], at: old });
  store.chatStore.appendEpisode(chat, { id: 'ep_20261202_02', date: '2026-12-02', title: '芒果过敏', summary: '小海对芒果过敏，吃饼干要看配料表', keywords: ['芒果', '过敏'], participants: ['u1'], at: old + 1000 });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '你还记得我芒果的事吗', ts: NOW });
  return card;
}

test('忘掉“我喜欢芒果”：只藏“喜欢+芒果”，不误伤“芒果过敏”（卡片/原文/episode/事件/摘要）', () => {
  const dir = tmpDir('whale-pred3-');
  const key = 'wechat:u:xiaohai';
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  const card = seedMangoStore(store, key);
  const chat = store.chatStore.chats.get(key);

  const r = store.removeNote(key, 'u1', '我喜欢芒果');
  const entry = chat.meta.forgotten[0];
  assert.ok(entry, '要立墓碑');
  assert.deepEqual(entry.preds, ['喜欢'], '谓词：喜欢');
  assert.ok(entry.terms.includes('芒果'), '话题词：芒果');
  assert.ok(r.cardRemoved >= 2, '人物卡：喜欢芒果偏好 + 聊芒果事件');
  assert.ok(r.rawMatches >= 1, '原文：喜欢芒果那条');
  assert.ok(r.episodeMatches >= 1, 'episode：聊芒果那条');

  // 人物卡：喜欢芒果没了，芒果过敏留着
  const prefTexts = personCard.activePreferences(card).map((p) => p.text);
  assert.ok(!prefTexts.some((t) => /喜欢/.test(t) && /芒果/.test(t)), '喜欢芒果偏好要删：' + prefTexts.join(' | '));
  assert.ok(prefTexts.includes('我对芒果过敏'), '芒果过敏偏好不能误删');
  const eventTitles = personCard.activeEvents(card).map((e) => e.title);
  assert.ok(!eventTitles.includes('聊芒果和水果'), '喜欢芒果事件要删');
  assert.ok(eventTitles.includes('芒果过敏'), '芒果过敏事件不能误删');

  // 摘要：喜欢那句删掉，过敏那句保留
  const ctx = store.buildContext({ key, uid: 'u1', name: '小海', query: '我芒果过敏的事', now: NOW });
  assert.doesNotMatch(ctx.summary, /喜欢/, '摘要里“喜欢芒果”那句要删：' + ctx.summary);
  assert.match(ctx.summary, /芒果过敏/, '过敏那句要留');
  assert.ok(ctx.events.some((e) => e.title === '芒果过敏'));
  assert.ok(!ctx.events.some((e) => /聊芒果/.test(e.title)));
  assert.match(ctx.recallBlock, /芒果过敏/, '过敏原文/档案还能翻到');
  assert.doesNotMatch(ctx.recallBlock, /最喜欢的水果是芒果/, '喜欢芒果原文不能翻到');

  // 预览：episode 只剩“芒果过敏”；原文只剩过敏那条
  const pv = store.recallPreview({ key, query: '我芒果的事', now: NOW });
  assert.deepEqual(pv.episodes.map((e) => e.title), ['芒果过敏']);
  assert.ok(pv.messages.every((m) => !/最喜欢.*芒果/.test(m.text)), '喜欢芒果原文不能出现');
  assert.ok(pv.messages.some((m) => /芒果过敏/.test(m.text)), '过敏原文要能翻到');

  // 重新“记住过敏”不解除；重新“记住喜欢芒果”才解除
  store.addNote(key, 'u1', '我对芒果过敏', { pinned: true, explicit: true });
  assert.equal(chat.meta.forgotten.length, 1, '重新记住“过敏”不该解除“喜欢芒果”的墓碑');
  store.addNote(key, 'u1', '我最喜欢的水果是芒果', { pinned: true, explicit: true });
  assert.equal(chat.meta.forgotten.length, 0, '重新记住“喜欢芒果”要解除墓碑');
  const ctx2 = store.buildContext({ key, uid: 'u1', name: '小海', query: '我芒果过敏的事', now: NOW });
  assert.match(ctx2.recallBlock, /最喜欢的水果是芒果/, '解除后喜欢芒果原文恢复可翻');
  store.close();
  cleanup(dir);
});

test('忘掉的持久化/未来抽取：墓碑重启后仍在；忘掉“喜欢芒果”后新说的“芒果过敏”仍入卡，新说的“喜欢吃芒果”被拦', () => {
  const dir = tmpDir('whale-pred4-');
  const key = 'wechat:u:xiaohai';
  let store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  seedMangoStore(store, key);
  store.removeNote(key, 'u1', '我喜欢芒果');
  store.close();

  store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  const chat = store.chatStore.chats.get(key);
  assert.ok(chat.meta.forgotten.some((e) => e.preds && e.preds.includes('喜欢') && e.terms.includes('芒果')), '重启后墓碑（含谓词）还在');

  // 未来抽取：过敏事实照常写；喜欢芒果被墓碑拦下
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我对芒果过敏，吃饼干要看配料表', ts: NOW + 1000 });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我喜欢吃芒果', ts: NOW + 2000 });
  const card = store.chatStore.getCard(chat, 'u1');
  const prefTexts = personCard.activePreferences(card).map((p) => p.text);
  assert.ok(!prefTexts.some((t) => /^我喜欢吃芒果$/.test(t)), '被忘掉的“喜欢吃芒果”不能再写回偏好：' + prefTexts.join(' | '));
  assert.ok(prefTexts.some((t) => /对芒果过敏/.test(t)), '“对芒果过敏”是另一件事，照常写回');
  // 重启后依旧屏蔽喜欢芒果
  const pv = store.recallPreview({ key, query: '我喜欢芒果的事', now: NOW + 3000 });
  assert.ok(!pv.messages.some((m) => /最喜欢的水果是芒果|我喜欢吃芒果/.test(m.text)));
  store.close();
  cleanup(dir);
});

test('忘掉“芒果”（不带谓词）：仍是话题级封杀，过敏也一起藏（保留旧语义）', () => {
  const dir = tmpDir('whale-pred5-');
  const key = 'wechat:u:xiaohai';
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  seedMangoStore(store, key);
  const chat = store.chatStore.chats.get(key);
  const r = store.removeNote(key, 'u1', '芒果');
  assert.deepEqual(chat.meta.forgotten[0].preds, [], '无谓词 → 话题级');
  assert.ok(r.rawMatches >= 2, '两条芒果原文都算命中');
  const pv = store.recallPreview({ key, query: '我芒果的事', now: NOW });
  assert.equal(pv.messages.length, 0, '喜欢+过敏都不再翻出');
  assert.equal(pv.episodes.length, 0);
  store.close();
  cleanup(dir);
});

/* ─────────────────────── 4) Store 透传 ─────────────────────── */

test('Store：复合问句/时间意图透传到 preview 与 buildContext', () => {
  const dir = tmpDir('whale-round3-');
  const key = 'wechat:u:xiaohai';
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  // 3 个旧事实 + 旧/新两条爬山
  const old = NOW - 50 * DAY;
  const seeds = [
    '我养了一只橘猫叫团子，特别能吃',
    '我最喜欢的水果是芒果',
    '我生日是5月20号，别忘了',
  ];
  // 按真实时间顺序追加（旧爬山 → 三个旧事实 → 最近爬山），避免“邻居上下文”把不同时间的消息拼在一起
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我很早以前说想去爬山看日出，结果下雨没去成', ts: NOW - 300 * DAY });
  for (const t of seeds) store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: t, ts: old });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我这周末又想去爬山看日出，天气预报说晴', ts: NOW - 3 * DAY });
  const chat = store.chatStore.chats.get(key);
  const covered = chat.messages[chat.messages.length - 1].seq;
  chat.summary.coveredThroughSeq = covered;
  chat.summary.segments = [];
  chat.summary.text = '';
  chat.meta.episode = null;
  store.chatStore.saveSummary(chat);
  store.chatStore.saveMeta(chat, { immediate: true });

  // 复合问句
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '你还记得我养了什么猫，喜欢吃什么，生日是哪天吗', ts: NOW });
  const pv = store.recallPreview({ key, query: '你还记得我养了什么猫，喜欢吃什么，生日是哪天吗', now: NOW });
  assert.equal(pv.analysis.multiTopic.length, 3);
  assert.match(pv.block, /团子/);
  assert.match(pv.block, /芒果/);
  assert.match(pv.block, /5月20/);
  const ctx = store.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我养了什么猫，喜欢吃什么，生日是哪天吗', now: NOW });
  assert.equal(ctx.recallInfo.multiTopic.length, 3);
  assert.match(ctx.recallBlock, /团子/);
  assert.match(ctx.recallBlock, /芒果/);
  assert.match(ctx.recallBlock, /5月20/);

  // 时间意图
  const oldCtx = store.buildContext({ key, uid: 'u1', name: '小海', query: '我很早以前说爬山看日出的事', now: NOW });
  assert.equal(oldCtx.recallInfo.temporal, 'old');
  assert.match(oldCtx.recallBlock, /没去成/);
  assert.doesNotMatch(oldCtx.recallBlock, /天气预报/);
  const recentPv = store.recallPreview({ key, query: '我上次说爬山看日出的事', now: NOW });
  assert.equal(recentPv.analysis.temporal, 'recent');
  assert.match(recentPv.block, /天气预报/);
  assert.doesNotMatch(recentPv.block, /没去成/);
  store.close();
  cleanup(dir);
});
