'use strict';

/**
 * 长期记忆第四轮：
 *   1) 精确时间窗口：上周/上上周/上个月/去年/昨天/今天/前天/前年… 只翻窗口内的记录；窗口内没有就空；
 *      邻居上下文也不跨窗口；多话题里每个子话题各自的时间窗；
 *   2) 追问/指代：它叫什么名字 / 那狗呢 / 然后呢 —— 没话题时借最近两条 user 消息的话题；
 *      带具体话题（那狗呢）时不被上一句带偏；指代词头（那/这只）不挡真话题；
 *   3) Store/preview 透传 timeRange/followup。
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
// 2026-12-16（周三）10:00 本地时间：上周=12/7~12/13，这周=12/14~12/20，上上周=11/30~12/6，上个月=11 月
const NOW = new Date(2026, 11, 16, 10, 0, 0).getTime();
const ts = (y, mo, d, h = 12) => new Date(y, mo - 1, d, h, 0, 0).getTime();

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

/* ─────────────────────── 1) 精确时间窗口 ─────────────────────── */

test('timeRangeOf：上周/上上周/上个月/去年/昨天/今天/前年 的起止（本地时区，周一为一周开始）', () => {
  const lastWeek = recall.timeRangeOf('我上周说爬山的事', NOW);
  assert.equal(lastWeek.label, '上周');
  assert.equal(new Date(lastWeek.from).getDay(), 1, '上周从周一开始');
  assert.equal(lastWeek.from, ts(2026, 12, 7, 0));
  assert.equal(lastWeek.to, ts(2026, 12, 14, 0));
  assert.equal(recall.timeRangeOf('上上周做了什么', NOW).from, ts(2026, 11, 30, 0));
  assert.equal(recall.timeRangeOf('上个月说搬家的事', NOW).from, ts(2026, 11, 1, 0));
  assert.equal(recall.timeRangeOf('上个月说搬家的事', NOW).to, ts(2026, 12, 1, 0));
  assert.equal(recall.timeRangeOf('去年去了哪', NOW).from, ts(2025, 1, 1, 0));
  assert.equal(recall.timeRangeOf('去年去了哪', NOW).to, ts(2026, 1, 1, 0));
  assert.equal(recall.timeRangeOf('昨天吃什么了', NOW).from, ts(2026, 12, 15, 0));
  assert.equal(recall.timeRangeOf('昨天吃什么了', NOW).to, ts(2026, 12, 16, 0));
  assert.equal(recall.timeRangeOf('今天早上喝了什么', NOW).from, ts(2026, 12, 16, 0));
  assert.equal(recall.timeRangeOf('前年做了什么', NOW).to, ts(2025, 1, 1, 0));
  assert.equal(recall.timeRangeOf('今天天气不错', NOW).label, '今天');
  assert.equal(recall.timeRangeOf('你还记得我那只猫叫什么吗', NOW), null);
});

function windowChat() {
  return plainChat([
    { text: '去年冬天我去哈尔滨看雪', ts: ts(2025, 12, 1) },
    { text: '我搬了新家，收拾了好几天', ts: ts(2026, 11, 10) },
    { text: '我上上周去图书馆借了书', ts: ts(2026, 12, 3) },
    { text: '我上周去爬山看日出', ts: ts(2026, 12, 10) },
    { text: '昨天我去吃了火锅', ts: ts(2026, 12, 15) },
    { text: '今天早上喝了豆浆', ts: ts(2026, 12, 16, 8) },
  ]);
}

test('时间窗口（原文）：只翻窗口里的；窗口内没有就空；邻居不跨窗口', () => {
  const chat = windowChat();
  const cases = [
    ['我去年去了哪', /哈尔滨/, /新家|爬山|火锅|豆浆/],
    ['我上个月说搬家的事', /新家/, /哈尔滨|爬山|火锅|豆浆/],
    ['我上上周做了什么', /图书馆/, /新家|爬山|火锅|豆浆/],
    ['我上周说爬山的事', /爬山/, /新家|图书馆|火锅|豆浆/],
    ['我昨天吃什么了', /火锅/, /新家|爬山|豆浆/],
    ['我今天早上喝了什么', /豆浆/, /新家|爬山|火锅/],
  ];
  for (const [q, want, notWant] of cases) {
    const out = recall.buildRecallBlock({ chat, query: q, now: NOW, budgetTokens: 900 });
    assert.ok(out.analysis.timeRange, q + ' 应识别时间窗口');
    assert.match(out.block, want, q + ' 窗口内的要翻到：' + out.block.replace(/\n/g, ' ').slice(0, 160));
    assert.doesNotMatch(out.block, notWant, q + ' 不能把别的时段带进来：' + out.block.replace(/\n/g, ' ').slice(0, 200));
  }
  // 窗口内没有：老实空，不拿别的时段凑
  const none = recall.buildRecallBlock({ chat, query: '我前年做了什么', now: NOW, budgetTokens: 900 });
  assert.equal(none.block, '');
  const noRange = recall.buildRecallBlock({ chat, query: '我上周说狗讲台词的事', now: NOW, budgetTokens: 900 });
  assert.equal(noRange.block, '', '上周窗口里没聊过狗讲台词 → 空，不能拿上周的爬山凑');
});

test('时间窗口（episode 档案）：去年/上个月/上周各翻各的，前年空', () => {
  const chat = plainChat([], [
    { id: 'ep_2025', date: '2025-12-01', title: '哈尔滨看雪', summary: '去年冬天去哈尔滨看雪', keywords: ['哈尔滨', '看雪'], at: ts(2025, 12, 1) },
    { id: 'ep_11', date: '2026-11-10', title: '搬家', summary: '搬了新家，收拾了好几天', keywords: ['搬家', '新家'], at: ts(2026, 11, 10) },
    { id: 'ep_12', date: '2026-12-10', title: '爬山看日出', summary: '上周去爬山看日出', keywords: ['爬山', '日出'], at: ts(2026, 12, 10) },
  ]);
  const lastYear = recall.buildRecallBlock({ chat, query: '我去年去了哪', now: NOW, budgetTokens: 900 });
  assert.match(lastYear.block, /哈尔滨/);
  assert.doesNotMatch(lastYear.block, /新家|爬山/);
  const lastMonth = recall.buildRecallBlock({ chat, query: '我上个月说搬家的事', now: NOW, budgetTokens: 900 });
  assert.match(lastMonth.block, /新家/);
  assert.doesNotMatch(lastMonth.block, /哈尔滨|爬山/);
  const lastWeek = recall.buildRecallBlock({ chat, query: '我上周去爬山了吗', now: NOW, budgetTokens: 900 });
  assert.match(lastWeek.block, /爬山/);
  assert.doesNotMatch(lastWeek.block, /哈尔滨|新家/);
  const none = recall.buildRecallBlock({ chat, query: '我前年做了什么', now: NOW, budgetTokens: 900 });
  assert.equal(none.block, '');
});

test('多话题 + 时间窗口：每个子话题各自的时间窗（上个月搬家 + 上周爬山）', () => {
  const chat = windowChat();
  const out = recall.buildRecallBlock({ chat, query: '我上个月说搬家的事，还有上周去爬山的事', now: NOW, budgetTokens: 900 });
  assert.equal(out.analysis.multiTopic.length, 2, '拆成两个子话题：' + JSON.stringify(out.analysis.multiTopic));
  assert.match(out.block, /新家/, '上个月 → 搬家');
  assert.match(out.block, /爬山/, '上周 → 爬山');
  assert.doesNotMatch(out.block, /哈尔滨|火锅|豆浆/);
});

/* ─────────────────────── 2) 追问 / 指代 ─────────────────────── */

function followupChat() {
  return plainChat([
    { text: '我养了一只橘猫叫团子，特别能吃', ts: NOW - 20 * DAY },
    { text: '嗯嗯，记住啦', role: 'assistant', ts: NOW - 20 * DAY + 1000 },
    { text: '我养了一只狗叫旺财，特别粘人', ts: NOW - 19 * DAY },
    { text: '嗯嗯，记住啦', role: 'assistant', ts: NOW - 19 * DAY + 1000 },
    { text: '我刚又看到一只橘猫', ts: NOW - 60000 },
    { text: '它叫什么名字', ts: NOW },
  ]);
}

test('追问「它叫什么名字」：借最近话题翻到猫；没有最近话题就空', () => {
  const chat = followupChat();
  const out = recall.buildRecallBlock({
    chat, query: '它叫什么名字', recentTexts: ['我刚又看到一只橘猫'],
    excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800,
  });
  assert.equal(out.analysis.followup, true);
  assert.equal(out.analysis.fromRecent, true);
  assert.match(out.block, /团子/, '借最近话题“橘猫”翻到猫');
  const none = recall.buildRecallBlock({
    chat, query: '它叫什么名字', recentTexts: [], excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800,
  });
  assert.equal(none.block, '', '没有最近话题就空，不能乱翻');
});

test('追问「那狗呢」：带了具体话题“狗”，不被上一句的猫带偏', () => {
  const chat = followupChat();
  const out = recall.buildRecallBlock({
    chat, query: '那狗呢', recentTexts: ['我刚又看到一只橘猫'],
    excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800,
  });
  assert.equal(out.analysis.followup, true);
  assert.equal(out.analysis.fromRecent, false, '有具体话题时不借最近话题');
  assert.match(out.block, /旺财/, '要翻到狗');
  assert.doesNotMatch(out.block, /团子/, '不能把猫的旧话带出来');
});

test('指代词头不挡话题：「那只狗叫什么名字」翻狗；「那猫叫什么」翻猫；「然后呢」借最近话题', () => {
  const chat = followupChat();
  const dog = recall.buildRecallBlock({
    chat, query: '那只狗叫什么名字', recentTexts: ['我刚又看到一只橘猫'],
    excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800,
  });
  assert.match(dog.block, /旺财/);
  assert.doesNotMatch(dog.block, /团子/, '“名字/叫”是泛问句词，不能把猫的旧话匹配进来');
  const cat = recall.buildRecallBlock({
    chat, query: '那猫叫什么', recentTexts: ['我刚看到一只狗'],
    excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800,
  });
  assert.match(cat.block, /团子/);
  assert.doesNotMatch(cat.block, /旺财/);
  const then = recall.buildRecallBlock({
    chat, query: '然后呢', recentTexts: ['我养了一只狗叫旺财，特别粘人'],
    excludeSeqs: new Set([5, 6]), now: NOW, budgetTokens: 800,
  });
  assert.equal(then.analysis.followup, true);
  assert.match(then.block, /旺财/);
});

/* ─────────────────────── 3) Store / preview 透传 ─────────────────────── */

test('Store：时间窗口与追问透传到 buildContext 与 recallPreview', () => {
  const dir = tmpDir('whale-round4-');
  const key = 'wechat:u:xiaohai';
  const store = new Store({ file: path.join(dir, 'data', 'store.json'), limits: { dialogueBudget: 16000, recallTokens: 800, relationsEnabled: false }, logger: null });
  // 按时间顺序追加：旧猫/旧狗 → 上周爬山 → 昨天火锅 → 最近一句“又看到橘猫”
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只橘猫叫团子，特别能吃', ts: ts(2026, 10, 1) });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '嗯嗯，记住啦', ts: ts(2026, 10, 1, 12) + 1000 });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只狗叫旺财，特别粘人', ts: ts(2026, 10, 2) });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '嗯嗯，记住啦', ts: ts(2026, 10, 2, 12) + 1000 });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我上周去爬山看日出', ts: ts(2026, 12, 10) });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '昨天我去吃了火锅', ts: ts(2026, 12, 15) });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我刚又看到一只橘猫', ts: NOW - 60000 });
  const chat = store.chatStore.chats.get(key);
  const covered = chat.messages[chat.messages.length - 1].seq;
  chat.summary.coveredThroughSeq = covered;
  chat.summary.segments = [];
  chat.summary.text = '';
  chat.meta.episode = null;
  store.chatStore.saveSummary(chat);
  store.chatStore.saveMeta(chat, { immediate: true });

  // 时间窗口
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我上周说爬山的事', ts: NOW });
  const pv = store.recallPreview({ key, query: '我上周说爬山的事', now: NOW });
  assert.equal(pv.analysis.timeRange.label, '上周');
  assert.match(pv.block, /爬山/);
  assert.doesNotMatch(pv.block, /火锅|团子|旺财/);
  const ctx = store.buildContext({ key, uid: 'u1', name: '小海', query: '我上周说爬山的事', now: NOW });
  assert.equal(ctx.recallInfo.timeRange.label, '上周');
  assert.match(ctx.recallBlock, /爬山/);
  assert.doesNotMatch(ctx.recallBlock, /火锅/);

  // 追问：另起一个干净的 chat（上一句就是“我刚又看到一只橘猫”，再上一句是旧狗，验证只借上一句）
  const keyB = 'wechat:u:xiaohai2';
  store.appendMessage(keyB, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只橘猫叫团子，特别能吃', ts: ts(2026, 10, 1) });
  store.appendMessage(keyB, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只狗叫旺财，特别粘人', ts: ts(2026, 10, 2) });
  store.appendMessage(keyB, { role: 'user', name: '小海', uid: 'u1', text: '我刚又看到一只橘猫', ts: NOW - 60000 });
  const chatB = store.chatStore.chats.get(keyB);
  // 只把两条旧消息算“已摘要”；“我刚又看到一只橘猫”留在 recent 窗口里（和真实聊天一样，不会被当成回忆目标）
  chatB.summary.coveredThroughSeq = chatB.messages[chatB.messages.length - 2].seq;
  chatB.summary.segments = [];
  chatB.summary.text = '';
  chatB.meta.episode = null;
  store.chatStore.saveSummary(chatB);
  store.chatStore.saveMeta(chatB, { immediate: true });
  store.appendMessage(keyB, { role: 'user', name: '小海', uid: 'u1', text: '它叫什么名字', ts: NOW });
  const fctx = store.buildContext({ key: keyB, uid: 'u1', name: '小海', query: '它叫什么名字', now: NOW });
  assert.equal(fctx.recallInfo.followup, true);
  assert.match(fctx.recallBlock, /团子/, '借上一句的话题翻到猫');
  const fpv = store.recallPreview({ key: keyB, query: '它叫什么名字', now: NOW });
  assert.equal(fpv.analysis.followup, true);
  assert.match(fpv.block, /团子/);
  store.close();
  cleanup(dir);
});
