'use strict';

/**
 * 聊天里的联网闭环：
 *  - 必搜/路由 need → 提示词注入【本轮需要联网核验】；
 *  - 回答没带来源/时间 → 补写一次；
 *  - 带出处的回答沉淀成事实，同话题再来直接复用；
 *  - enabled=false / 工具不可用 → 如实说没联网，不假装查过。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Bot } = require('../src/pipeline/chat');
const { Store } = require('../src/memory/store');
const { DEFAULT_CONFIG } = require('../src/infra/config');
const searchStats = require('../src/services/searchStats');
const searchFacts = require('../src/services/searchFacts');

function makeFixture(t, { routerReply = '{"need":false}', nativeOk = true, enabled = true, reply } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-search-flow-'));
  const dataDir = path.join(dir, 'data');
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.paths = { ...(config.paths || {}), root: dir, dataDir };
  config.websearch = {
    ...config.websearch,
    enabled, native: true, proactive: true, searchRatio: 'high',
    timeoutMs: 1000, dailyLimit: 200, perChatCooldownSec: 30,
    requireCitation: true, factTtlMinutes: 30,
  };
  config.links.enabled = false;
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const calls = [];
  const llm = {
    isMock: false,
    model: 'deepseek-flash',
    canNativeSearch: () => nativeOk,
    complete: async (args) => {
      const system = String(args.system || '');
      const user0 = (args.turns && args.turns[0] && args.turns[0].content) || '';
      // 动态块（联网指令/证据）在尾部 user 消息里，判断时要把 system + turns 合起来看
      const full = system + '\n' + (args.turns || []).map((x) => (x && x.content) || '').join('\n');
      if (user0.includes('这句话：')) {
        calls.push({ kind: 'router', system, user0, full, webSearch: args.webSearch });
        return routerReply;
      }
      calls.push({ kind: 'chat', system, user0, full, webSearch: args.webSearch });
      if (typeof reply === 'function') return reply({ system, user0, full, calls });
      if (system.includes('必须补出处')) return '据 12 月 14 日某媒体报道，显卡行情两千多。';
      if (full.includes('刚联网搜到的资料')) return '刚查到：据 12 月 14 日某媒体报道，显卡行情两千多。';
      return '显卡行情两千多，还行吧。';
    },
  };
  const bot = new Bot({ config, store, llm, logger: null, mockChunkDelayMs: 0 });
  t.after(() => {
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* ignore */ }
  });
  return {
    bot, store, config, dataDir, calls,
    msg: (text) => ({ platform: 'web', chatId: 'flow-chat', chatType: 'private', senderId: 'u1', senderName: '小海', text }),
    chatCalls: () => calls.filter((c) => c.kind === 'chat'),
    routerCalls: () => calls.filter((c) => c.kind === 'router'),
  };
}

test('必搜 → 注入联网核验 → 回答没出处补写一次 → 带出处沉淀，第二次直接复用', async (t) => {
  searchStats.reset();
  const f = makeFixture(t);
  const first = await f.bot.handle(f.msg('查一下显卡行情'));
  assert.equal(first.action, 'reply');
  assert.match(first.reply, /据 12 月 14 日/);
  const chats1 = f.chatCalls();
  assert.equal(chats1.length, 2, '第一次没带出处，应补写一次');
  assert.match(chats1[0].full, /本轮需要联网核验/);
  assert.match(chats1[0].full, /显卡行情/);
  assert.match(chats1[1].system, /必须补出处/);
  assert.match(chats1[1].system, /必须补出处/);
  assert.equal(chats1[0].webSearch, true);

  // 带出处的回答沉淀为事实
  const fact = searchFacts.lookup(f.dataDir, '显卡行情', { now: new Date(), ttlMs: 60000 });
  assert.ok(fact, '带出处的回答要沉淀成事实');
  assert.match(fact.text, /显卡行情两千多/);
  const sum1 = searchStats.summary(f.dataDir);
  assert.equal(sum1.totals.searches, 1);
  assert.equal(sum1.totals.citationsCited, 1);

  // 第二次同话题：直接复用上次事实，不再要求联网，也不再多调一次模型
  const before = f.chatCalls().length;
  const second = await f.bot.handle(f.msg('搜一下显卡行情'));
  assert.equal(second.action, 'reply');
  const chats2 = f.chatCalls();
  assert.equal(chats2.length, before + 1, '复用事实且回答有出处，不该再补写');
  const last = chats2[chats2.length - 1];
  assert.match(last.full, /刚联网搜到的资料/);
  assert.match(last.full, /上次联网查到的「显卡行情」/);
  assert.match(second.reply, /据 12 月 14 日/);
  const sum2 = searchStats.summary(f.dataDir);
  assert.equal(sum2.totals.searches, 1, '事实复用不占当日搜索额度');
});

test('灰区路由判 need → 计划注入提示词，回答带出处', async (t) => {
  searchStats.reset();
  const f = makeFixture(t, {
    routerReply: '{"need":true,"query":"某产品 口碑","fresh":"normal"}',
    reply: ({ full }) => (full.includes('本轮需要联网核验') ? '据 12 月 14 日某评测说，这产品口碑还行。' : '不知道。'),
  });
  const out = await f.bot.handle(f.msg('这个靠谱吗？'));
  assert.equal(out.action, 'reply');
  assert.equal(f.routerCalls().length, 1);
  const chats = f.chatCalls();
  assert.equal(chats.length, 1, '有出处，不需要补写');
  assert.match(chats[0].full, /本轮需要联网核验/);
  assert.match(chats[0].full, /某产品 口碑/);
  assert.match(out.reply, /据 12 月 14 日/);
  assert.equal(searchStats.summary(f.dataDir).totals.searches, 1);
});

test('工具不可用：如实告知没联网，不注入“必须搜”，不补写', async (t) => {
  searchStats.reset();
  const f = makeFixture(t, { nativeOk: false, reply: () => '这个我查不了，不确定现在什么价。' });
  const out = await f.bot.handle(f.msg('查一下显卡行情'));
  assert.equal(out.action, 'reply');
  const chats = f.chatCalls();
  assert.equal(chats.length, 1, '不做出处补写');
  assert.match(chats[0].full, /没有可用的联网搜索/);
  assert.doesNotMatch(chats[0].full, /本轮需要联网核验/);
  const sum = searchStats.summary(f.dataDir);
  assert.equal(sum.totals.searches, 0, '没真搜就不记搜索');
});

test('关闭联网：工具不声明、提示未联网、不搜不补写', async (t) => {
  searchStats.reset();
  const f = makeFixture(t, { enabled: false, nativeOk: false, reply: () => '我这边没联网，不知道现在什么价。' });
  const out = await f.bot.handle(f.msg('查一下显卡行情'));
  assert.equal(out.action, 'reply');
  const chats = f.chatCalls();
  assert.equal(chats.length, 1);
  assert.equal(chats[0].webSearch, false, 'enabled=false 时聊天不该再声明联网工具');
  assert.match(chats[0].full, /联网搜索已关闭/);
  assert.equal(searchStats.summary(f.dataDir).totals.searches, 0);
});

test('不搜的题：明确告诉模型这题不用联网，也不补写', async (t) => {
  searchStats.reset();
  const f = makeFixture(t, { reply: () => '累了就早点躺下，别硬撑。' });
  const out = await f.bot.handle(f.msg('今天好累啊'));
  assert.equal(out.action, 'reply');
  const chats = f.chatCalls();
  assert.equal(chats.length, 1);
  assert.match(chats[0].full, /这题不需要联网/);
  assert.equal(f.routerCalls().length, 0, '情绪类不调路由');
  assert.equal(searchStats.summary(f.dataDir).totals.searches, 0);
});
