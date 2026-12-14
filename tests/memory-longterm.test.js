'use strict';

/**
 * 长期记忆：旧对话原文回忆 + episode 摘要档案 + 事件检索加权 + 预算分片 + 聊天注入。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recall = require('../src/memory/recall');
const retrieval = require('../src/memory/retrieval');
const personCard = require('../src/memory/personCard');
const { Store } = require('../src/memory/store');
const { planBudget } = require('../src/memory/budgetPlan');
const budget = require('../src/memory/budget');
const { LIMITS } = require('../src/memory/constants');
const { Bot } = require('../src/pipeline/chat');
const { DEFAULT_CONFIG } = require('../src/infra/config');

const DAY = 86400000;
const NOW = 1_760_000_000_000; // 固定时间，避免测试随真实时钟漂移

function plainChat(messages = [], episodes = [], people = []) {
  const chat = {
    chatId: 'wechat:u:test',
    messages: messages.map((m, i) => ({
      id: m.id || `msg_${i + 1}`, seq: m.seq || i + 1, role: m.role || 'user',
      name: m.name || '小海', uid: 'u1', text: m.text, ts: m.ts || (NOW - (messages.length - i) * 60000),
    })),
    episodes,
    people: new Map(people.map((c) => [c.uid, c])),
    meta: { episode: null },
  };
  return chat;
}

test('查询分析：回忆信号、寒暄跳过、只留话题词', () => {
  assert.equal(recall.analyzeQuery('今天好累啊').skip, true);
  assert.equal(recall.analyzeQuery('在吗').skip, true);
  assert.equal(recall.analyzeQuery('你还记得我生日吗').force, true);
  assert.ok(recall.analyzeQuery('你还记得我生日吗').strong.includes('生日'));
  assert.ok(recall.analyzeQuery('我上次说的那个狗讲台词的事').strong.includes('台词'));
  assert.equal(recall.analyzeQuery('橘猫').skip, false);
  assert.equal(recall.analyzeQuery('我是不是说过喜欢吃什么').force, true);
  assert.equal(recall.analyzeQuery('').skip, true);
});

test('事件检索：最近两句话不再盖过当前问题', () => {
  const card = personCard.newCard({ chatId: 'wechat:u:a', uid: 'u1', name: '小海', now: NOW });
  personCard.addEvent(card, {
    date: '2026-12-14', title: '抽运势签与熬夜表情包', summary: '今日运势抽到宜早睡，还发了熬夜表情包',
    keywords: ['运势', '表情包'], participants: ['u1'], importance: 0.9, confidence: 0.9,
    source: { chatId: 'wechat:u:a', messageIds: ['m1'] },
  }, { chatId: 'wechat:u:a', now: NOW });
  personCard.addEvent(card, {
    date: '2026-12-14', title: '讲台词与说我是狗的误会', summary: '狗一脸认真听我讲台词，结果被说我是狗',
    keywords: ['台词', '狗'], participants: ['u1'], importance: 0.5, confidence: 0.8,
    source: { chatId: 'wechat:u:a', messageIds: ['m2'] },
  }, { chatId: 'wechat:u:a', now: NOW });
  // 旧写法：query 和最近两条平权 → 刚聊的「今日运势」会抢走最高分；现在当前这句权重 2.0、最近两句只 0.55
  const picked = retrieval.selectEvents(card, {
    query: '我上次说的那个狗讲台词的事',
    recentTexts: ['今日运势', '（表情包）熬夜'],
    now: NOW, topK: 2,
  });
  assert.match(picked[0].title, /讲台词/);
  assert.equal(picked[0].expand, true, '真正相关的事件应展开详情');
});

test('预算：recall 从 recent 里划出，不动 memory/summary/reserve；默认不传=老行为', () => {
  const base = planBudget(16000);
  const withR = planBudget(16000, { recallTokens: 800 });
  assert.equal(base.recall, 0);
  assert.equal(base.total, 16000);
  assert.equal(withR.recall, 800);
  assert.equal(withR.recent, base.recent - 800);
  assert.equal(withR.memory, base.memory);
  assert.equal(withR.summary, base.summary);
  assert.equal(withR.reserve, base.reserve);
  assert.equal(withR.total, 16000);
  // 小预算：不跌破 recent 底线 → recall 让位
  const small = planBudget(2000, { recallTokens: 800 });
  assert.equal(small.recall, 0);
  assert.equal(small.total, 2000);
  // 上限夹住
  assert.ok(planBudget(20000, { recallTokens: 5000 }).recall <= LIMITS.recallMaxTokens);
  // buildBudget 口径一致
  const b = budget.buildBudget('system', { dialogueBudget: 16000, recallTokens: 800, turns: [] });
  assert.equal(b.recallTokens, 800);
  assert.equal(b.plan.recall, 800);
});

test('原文回忆：能翻到很早的原话与邻居上下文；媒体描述/寒暄/无关问题不误翻', () => {
  const t = (daysAgo) => NOW - daysAgo * DAY;
  const chat = plainChat([
    { seq: 1, role: 'user', text: '我养了一只橘猫叫团子，特别能吃', ts: t(40) },
    { seq: 2, role: 'assistant', text: '团子这名字可爱，几岁了', ts: t(40) + 1000 },
    { seq: 3, role: 'user', text: '（对方发了一张图片，画面是：一只橘猫趴在键盘上，背景是书桌和显示器，画面内容描述很长）', ts: t(39) },
    { seq: 4, role: 'user', text: '我生日是5月20号，别忘了', ts: t(30) },
    { seq: 5, role: 'assistant', text: '5月20号，记下了', ts: t(30) + 1000 },
    { seq: 6, role: 'user', text: '我下个月要去成都出差', ts: t(20) },
    { seq: 7, role: 'assistant', text: '成都好啊，记得吃火锅', ts: t(20) + 1000 },
    { seq: 8, role: 'user', text: '今日运势', ts: t(1) },
  ]);
  const q1 = recall.recallMessages(chat, { query: '你还记得我那只橘猫叫什么吗', analysis: recall.analyzeQuery('你还记得我那只橘猫叫什么吗'), now: NOW });
  assert.ok(q1.some((h) => h.lines.some((l) => /团子/.test(l.text))), '要翻到橘猫叫团子');
  assert.ok(q1.every((h) => h.lines.every((l) => !/画面是：|画面内容描述/.test(l.text))), '媒体描述不参与回忆');
  assert.ok(q1.some((h) => h.lines.length >= 2), '最好带上前后的邻居');
  assert.match(q1[0].date, /月/);

  const q2 = recall.recallMessages(chat, { query: '我生日是哪天', analysis: recall.analyzeQuery('我生日是哪天'), now: NOW });
  assert.ok(q2.some((h) => h.lines.some((l) => /5月20号/.test(l.text))));

  const q3 = recall.recallMessages(chat, { query: '我是不是说过要去成都', analysis: recall.analyzeQuery('我是不是说过要去成都'), now: NOW });
  assert.ok(q3.some((h) => h.lines.some((l) => /成都/.test(l.text))));

  // 完全没聊过的事不硬凑
  const q4 = recall.recallMessages(chat, { query: '你还记得我上次说的狗讲台词的事吗', analysis: recall.analyzeQuery('你还记得我上次说的狗讲台词的事吗'), now: NOW });
  assert.equal(q4.length, 0, '没聊过就返回空，不能拿单字乱配');
  // 情绪/寒暄不翻
  const q5 = recall.recallMessages(chat, { query: '今天好累啊', analysis: recall.analyzeQuery('今天好累啊'), now: NOW });
  assert.equal(q5.length, 0);
  // recent 窗口里已有的不重复翻
  const q6 = recall.recallMessages(chat, { query: '你还记得我那只橘猫叫什么吗', analysis: recall.analyzeQuery('你还记得我那只橘猫叫什么吗'), now: NOW, excludeSeqs: new Set([1, 2]) });
  assert.ok(!q6.some((h) => h.seq === 1), 'recent 里的消息不再重复进回忆块');
});

test('episode 档案：摘要可检索；旧事件能反推候选；同一 episode 多条事件合并；当前 episode 排除', () => {
  const card = personCard.newCard({ chatId: 'c', uid: 'u1', name: '小海', now: NOW });
  personCard.addEvent(card, {
    id: 'evt_ep_20261110_03_abc123', date: '2026-11-10', title: '加班到很晚', summary: '小海说连续加班，周末只想躺着',
    keywords: ['加班', '累'], participants: ['u1'], importance: 0.6, confidence: 0.8,
    source: { chatId: 'c', messageIds: ['m1'] },
  }, { chatId: 'c', now: NOW });
  const chat = plainChat([], [
    { id: 'ep_20261120_04', date: '2026-11-20', title: '医院体检', summary: '约了周五早上八点去医院体检，要空腹', keywords: ['体检', '医院'], at: NOW - 25 * DAY },
    { id: 'ep_20261125_05', date: '2026-11-25', title: '养猫日常', summary: '橘猫团子最近掉毛厉害，还挑食', keywords: ['橘猫', '团子'], at: NOW - 20 * DAY },
  ], [card]);
  const eps1 = recall.recallEpisodes(chat, { analysis: recall.analyzeQuery('体检约的几点'), now: NOW });
  assert.equal(eps1[0].title, '医院体检');
  const eps2 = recall.recallEpisodes(chat, { analysis: recall.analyzeQuery('团子最近怎么样'), now: NOW });
  assert.equal(eps2[0].title, '养猫日常');
  const eps3 = recall.recallEpisodes(chat, { analysis: recall.analyzeQuery('你还记得加班那阵吗'), now: NOW });
  assert.ok(eps3.some((e) => /加班/.test(e.title)), '老数据没有档案时从事件反推');
  // 排除指定 episode
  const eps4 = recall.recallEpisodes(chat, { analysis: recall.analyzeQuery('体检约的几点'), now: NOW, excludeIds: new Set(['ep_20261120_04']) });
  assert.ok(!eps4.some((e) => e.id === 'ep_20261120_04'));
});

test('回忆块：有预算上限、超了从弱到强丢；没命中返回空', () => {
  const chat = plainChat([
    { seq: 1, role: 'user', text: '我养了一只橘猫叫团子，特别能吃', ts: NOW - 30 * DAY },
    { seq: 2, role: 'user', text: '我生日是5月20号', ts: NOW - 20 * DAY },
  ]);
  const ok = recall.buildRecallBlock({ chat, query: '你还记得我那只橘猫叫什么吗', now: NOW, budgetTokens: 800 });
  assert.match(ok.block, /更早以前聊过的/);
  assert.match(ok.block, /团子/);
  assert.ok(ok.tokens <= 800);
  const tight = recall.buildRecallBlock({ chat, query: '你还记得我那只橘猫叫什么吗', now: NOW, budgetTokens: 40 });
  assert.equal(tight.block, '', '预算塞不下就整块放弃，不截半句');
  const none = recall.buildRecallBlock({ chat, query: '你还记得我上次说的狗讲台词的事吗', now: NOW, budgetTokens: 800 });
  assert.equal(none.block, '');
});

test('Store 集成：旧消息进 recallBlock、预算/字段齐全；关闭时老行为不变；不跨会话', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-longterm-'));
  const key = 'wechat:u:xiaohai';
  const mk = (recallTokens) => new Store({
    file: path.join(dir, 'data', 'store.json'),
    limits: { dialogueBudget: 16000, recallTokens, relationsEnabled: false },
  });
  // 先灌旧消息 + 设成已摘要（covered），让它们不在 recent 窗口
  let store = mk(800);
  const tOld = NOW - 40 * DAY;
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只橘猫叫团子，特别能吃', ts: tOld });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '团子这名字可爱', ts: tOld + 1000 });
  const chat = store.chatStore.chats.get(key);
  const lastOld = chat.messages[chat.messages.length - 1].seq;
  chat.summary.coveredThroughSeq = lastOld;
  chat.summary.text = '小海说他养了一只橘猫叫团子。';
  store.chatStore.saveSummary(chat);
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '你还记得我那只橘猫叫什么吗', ts: NOW });
  const ctx = store.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我那只橘猫叫什么吗', now: NOW });
  assert.ok(ctx.plan.recall > 0);
  assert.match(ctx.recallBlock, /更早以前聊过的/);
  assert.match(ctx.recallBlock, /团子/);
  assert.ok(ctx.recallTokens > 0);
  assert.equal(ctx.recallInfo.messages >= 1, true);
  assert.ok(ctx.recent.length >= 1, '最近消息仍在 recent 里');
  assert.match(ctx.recallBlock, /团子/);
  // 预览接口（只读）也能翻到
  const pv = store.recallPreview({ key, query: '你还记得我那只橘猫叫什么吗', now: NOW, uid: 'u1', name: '小海' });
  assert.match(pv.block, /团子/);
  assert.ok(pv.messages.length >= 1);
  assert.equal(pv.planRecall, 800);
  assert.equal(store.recallPreview({ key: 'wechat:u:nobody', query: '团子', now: NOW }), null);
  // 不跨会话：另一个会话看不到团子
  const keyB = 'wechat:u:other';
  store.appendMessage(keyB, { role: 'user', name: '阿明', uid: 'u2', text: '我养了一只猫叫年糕', ts: tOld });
  const chatB = store.chatStore.chats.get(keyB);
  chatB.summary.coveredThroughSeq = chatB.messages[chatB.messages.length - 1].seq;
  store.chatStore.saveSummary(chatB);
  store.appendMessage(keyB, { role: 'user', name: '阿明', uid: 'u2', text: '你还记得我的猫叫什么吗', ts: NOW });
  const ctxB = store.buildContext({ key: keyB, uid: 'u2', name: '阿明', query: '你还记得我那只橘猫叫什么吗', now: NOW });
  assert.doesNotMatch(ctxB.recallBlock || '', /团子/);
  store.close();
  // 关闭 recallTokens：没有 recallBlock，旧行为一致
  store = mk(0);
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只橘猫叫团子', ts: tOld });
  const chat2 = store.chatStore.chats.get(key);
  chat2.summary.coveredThroughSeq = chat2.messages[chat2.messages.length - 1].seq;
  store.chatStore.saveSummary(chat2);
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '你还记得我那只橘猫叫什么吗', ts: NOW });
  const ctx2 = store.buildContext({ key, uid: 'u1', name: '小海', query: '你还记得我那只橘猫叫什么吗', now: NOW });
  assert.equal(ctx2.recallBlock, '');
  assert.equal(ctx2.plan.recall, 0);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 });
});

test('原文回忆评估：10 个旧事实，recall@3 ≥ 80%', () => {
  const facts = [
    ['我养了一只橘猫叫团子，特别能吃', '你还记得我那只橘猫叫什么吗', '团子'],
    ['我生日是5月20号，别忘了', '我生日是哪天', '5月20'],
    ['我对花生过敏，吃饼干要看配料表', '我吃花生会过敏吗', '过敏'],
    ['我下个月要去成都出差', '我是不是说过要去成都', '成都'],
    ['我正在准备考研，每天复习到很晚', '我考研复习得怎么样了', '考研'],
    ['我住在杭州，公司在滨江', '我住哪来着', '杭州'],
    ['我在学吉他，刚学会一首歌', '我吉他学得怎么样了', '吉他'],
    ['我周末答应了陪朋友去医院复查', '我周末答应陪谁去医院', '医院'],
    ['我最喜欢的水果是芒果', '我最喜欢的水果是什么', '芒果'],
    ['我妹妹今年考上了大学', '我妹妹考上大学了吗', '大学'],
  ];
  const msgs = [];
  let seq = 1;
  const base = NOW - 70 * DAY;
  facts.forEach(([text], i) => {
    msgs.push({ seq: seq++, role: 'user', name: '小海', text, ts: base + i * 5 * DAY });
    msgs.push({ seq: seq++, role: 'assistant', name: '鲸鲸', text: '嗯嗯，记住了', ts: base + i * 5 * DAY + 1000 });
    msgs.push({ seq: seq++, role: 'user', name: '小海', text: '今天上班好累啊', ts: base + i * 5 * DAY + 5000 });
    msgs.push({ seq: seq++, role: 'assistant', name: '鲸鲸', text: '早点休息吧', ts: base + i * 5 * DAY + 6000 });
  });
  const chat = plainChat(msgs);
  let hit = 0;
  for (const [text, q, want] of facts) {
    const a = recall.analyzeQuery(q);
    const hits = recall.recallMessages(chat, { query: q, analysis: a, now: NOW, topK: 3 });
    const got = hits.some((h) => h.lines.some((l) => l.text.includes(want)));
    if (got) hit += 1;
    else assert.fail(`「${q}」该翻到「${text}」，实际：${hits.map((h) => h.lines.map((l) => l.text).join(' / ')).join(' || ') || '（空）'}`);
  }
  const rate = hit / facts.length;
  console.log(`  原文回忆 recall@3：${hit}/${facts.length} = ${(rate * 100).toFixed(0)}%`);
  assert.ok(rate >= 0.8, `原文回忆 recall@3 ${(rate * 100).toFixed(0)}% < 80%`);
});

test('episode 关闭时写入 episodes.jsonl 档案，重启后还能按话题翻到', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ep-archive-'));
  const key = 'wechat:u:xiaohai';
  const fakeLlm = {
    isMock: false,
    async complete() {
      return JSON.stringify({
        summary: '小海在聊周末去爬山，说想早起看日出，还没定去哪座山。',
        facts: [],
        traits: [],
        events: [{ uid: 'u1', title: '约周末爬山看日出', summary: '小海说周末想去爬山看日出，还没定去哪座山。', keywords: ['爬山', '日出'], importance: 0.7, confidence: 0.8 }],
        threads: [],
      });
    },
  };
  let store = new Store({ file: path.join(dir, 'data', 'store.json'), logger: null });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '周末想去爬山看日出', ts: Date.now() - 5000 });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '去哪座山想好了吗', ts: Date.now() - 4000 });
  store.llm = fakeLlm;
  const closed = await store.closeEpisode(key, { llm: fakeLlm, now: Date.now(), reason: 'manual' });
  assert.equal(closed.closed, true);
  const chat = store.chatStore.chats.get(key);
  assert.equal(chat.episodes.length, 1);
  assert.match(chat.episodes[0].title, /爬山|日出/);
  assert.ok(fs.existsSync(path.join(chat.dir, 'episodes.jsonl')));
  store.close();

  // 重启：重新从磁盘加载档案
  store = new Store({ file: path.join(dir, 'data', 'store.json'), logger: null, limits: { recallTokens: 800 } });
  const loaded = store.chatStore.chats.get(key);
  assert.equal(loaded.episodes.length, 1);
  const pv = store.recallPreview({ key, query: '你还记得我周末要去干嘛吗', now: Date.now() });
  assert.ok(pv.episodes.some((e) => /爬山/.test(e.title)), '重启后仍能按话题翻到 episode');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 });
});

test('聊天端到端：旧事被注入提示词；寒暄不注入；手动「记住」仍长期生效', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-longterm-bot-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.paths = { ...(config.paths || {}), root: dir, dataDir: path.join(dir, 'data') };
  config.links.enabled = false;
  config.features.relations = false;
  const { Store: S } = require('../src/memory/store');
  const { dataDir, root } = config.paths;
  const store = new S({
    file: path.join(dataDir, 'store.json'),
    dir: path.join(dataDir, 'memory'),
    limits: { ...config.memory, relationsEnabled: false },
  });
  t.after(() => {
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch { /* ignore */ }
  });
  const key = 'wechat:u:wxid_xiaohai';
  const old = Date.now() - 30 * 86400000;
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我养了一只橘猫叫团子，特别能吃', ts: old });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '团子这名字可爱', ts: old + 1000 });
  const chat = store.chatStore.chats.get(key);
  chat.summary.coveredThroughSeq = chat.messages[chat.messages.length - 1].seq;
  chat.summary.text = '小海说他养了一只橘猫叫团子。';
  store.chatStore.saveSummary(chat);

  const calls = [];
  const llm = {
    isMock: false, model: 'deepseek-flash', canNativeSearch: () => true,
    complete: async (args) => {
      const system = String(args.system || '');
      const turns = (args.turns || []).map((x) => (x && x.content) || '').join('\n');
      if (turns.includes('这句话：')) return '{"need":false}';
      calls.push({ system, turns });
      return '记得啊，你那只橘猫叫团子。';
    },
  };
  const bot = new Bot({ config, store, llm, logger: null, mockChunkDelayMs: 0 });
  const msg = (text) => ({ platform: 'wechat', chatId: 'wxid_xiaohai', chatType: 'private', senderId: 'u1', senderName: '小海', text });
  const out = await bot.handle(msg('你还记得我那只橘猫叫什么吗'));
  assert.equal(out.action, 'reply');
  const last = calls[calls.length - 1];
  const fullPrompt = `${last.system}\n${last.turns}`;
  assert.match(fullPrompt, /更早以前聊过的/);
  assert.match(fullPrompt, /团子/);
  assert.match(out.reply, /团子/);

  // 寒暄不翻旧事
  calls.length = 0;
  await bot.handle(msg('今天好累啊'));
  const calm = calls[calls.length - 1];
  assert.doesNotMatch(`${calm.system}\n${calm.turns}`, /更早以前聊过的/);

  // 手动「记住」：写入人物卡，长期可见
  await bot.handle(msg('记住：我最喜欢的水果是芒果'));
  const card = store.chatStore.getCard(store.chatStore.chats.get(key), 'u1');
  const all = [...(card.preferences || []), ...(card.traits || []), ...(card.events || [])].map((x) => x.text || x.summary || '').join('\n');
  assert.match(all, /芒果/, '手动记住的要进人物卡');
});
