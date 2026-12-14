'use strict';

/**
 * 联网搜索触发规则：该搜的必搜、不该搜的不搜、灰区才路由；query 去敏；来源检查。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const triggers = require('../src/core/search/triggers');

test('必搜：明确要求查 / 天气 / 热搜', () => {
  for (const t of ['帮我查一下 iPhone 16 Pro 的价格', '搜一下显卡行情', '今天北京天气怎么样', 'B站热搜', '今日新闻', '微博热榜']) {
    const r = triggers.classify(t, { ratio: 'balanced' });
    assert.equal(r.decision, 'must', t + ' → ' + JSON.stringify(r));
  }
});

test('必搜：时效/易变话题的事实询问（今天、价格、比赛、发布会）', () => {
  for (const t of ['今天显卡多少钱', '昨天那场比赛结果', '今天有什么新闻', 'iPhone 最新款什么时候发布', '今儿有什么发布会消息', '小米汽车召回的新闻有哪些']) {
    const r = triggers.classify(t, { ratio: 'balanced' });
    assert.equal(r.decision, 'must', t + ' → ' + JSON.stringify(r));
  }
  assert.equal(triggers.classify('今天显卡多少钱').fresh, 'strict');
  assert.equal(triggers.classify('今天有什么新闻').source, undefined);
});

test('不搜：闲聊 / 情绪 / 私人 / 观点 / 创作 / 本地时间', () => {
  const cases = [
    ['hello', 'chitchat'], ['晚安', 'chitchat'], ['今天好累啊', 'personal_or_opinion'],
    ['我朋友最近总说工作没意思', 'personal_or_opinion'], ['你觉得今天的新闻好看吗', 'personal_or_opinion'],
    ['写一集', 'creative'], ['把第2集结局改成她升职了', 'creative'],
    ['今天几号', 'local_time'], ['今天星期几', 'local_time'], ['在吗', 'chitchat'],
  ];
  for (const [t, reason] of cases) {
    const r = triggers.classify(t, { ratio: 'high' });
    assert.equal(r.decision, 'never', t + ' → ' + JSON.stringify(r));
    assert.equal(r.reason, reason, t);
  }
});

test('灰区交给路由；high 档把带专名/传闻的陈述也交给路由', () => {
  assert.equal(triggers.classify('这个靠谱吗？').decision, 'auto');
  assert.equal(triggers.classify('MacBook Pro M4 和 M5 哪个更值得买').decision, 'auto');
  assert.equal(triggers.classify('这个靠谱吗？', { ratio: 'high' }).decision, 'auto');
  // high 更积极：带英文/数字/求证词的陈述 → auto；闲聊仍不搜
  assert.equal(triggers.classify('MacBook Pro M4 好像降价了', { ratio: 'balanced' }).decision, 'never');
  assert.equal(triggers.classify('MacBook Pro M4 好像降价了', { ratio: 'high' }).decision, 'auto');
  assert.equal(triggers.classify('我要去上课了', { ratio: 'high' }).decision, 'never');
});

test('conservative 档只保留明确要求 + 天气/热搜', () => {
  assert.equal(triggers.classify('查一下显卡行情', { ratio: 'conservative' }).decision, 'must');
  assert.equal(triggers.classify('今天显卡多少钱', { ratio: 'conservative' }).decision, 'never');
  assert.equal(triggers.classify('这个靠谱吗？', { ratio: 'conservative' }).decision, 'never');
});

test('sanitizeQuery：去掉 @、电话、链接、请求动词与标点，保留话题词', () => {
  assert.equal(triggers.sanitizeQuery('@小明 帮我查一下 iPhone 16 Pro 的价格？'), 'iPhone 16 Pro 的价格');
  assert.equal(triggers.sanitizeQuery('帮我搜一下 13800138000 的归属地'), '的归属地'.trim() || '的归属地');
  assert.equal(triggers.sanitizeQuery('查一下 https://example.com/a 这个价格'), '这个价格');
  assert.ok(triggers.sanitizeQuery('啊'.repeat(100), 20).length <= 20);
  assert.equal(triggers.sanitizeQuery('搜一下'), '搜一下');
});

test('hasCitation：来源/日期/说没查到 都算有交付；空话不算', () => {
  assert.equal(triggers.hasCitation('据 12 月 14 日新华社报道，新款今天发布。'), true);
  assert.equal(triggers.hasCitation('我查了下，官方公告说下周开售。'), true);
  assert.equal(triggers.hasCitation('没查到最新的消息，不确定。'), true);
  assert.equal(triggers.hasCitation('详见 https://example.com/news'), true);
  assert.equal(triggers.hasCitation('这个应该就是最新款吧，买它没错。'), false);
  assert.equal(triggers.hasCitation(''), false);
});

test('freshText / 指令：必搜指令带主题与新鲜度，不搜指令防止假装查过', () => {
  const plan = { need: true, kind: 'web', query: '显卡 价格', fresh: 'strict', source: 'rule' };
  const d = triggers.planDirective(plan, { strictDays: 7, normalDays: 30 });
  assert.match(d, /本轮需要联网核验/);
  assert.match(d, /显卡 价格/);
  assert.match(d, /最近 7 天/);
  assert.match(d, /自然带来源和时间/);
  assert.match(d, /查不到最新/);
  const no = triggers.noSearchDirective({ need: false, reason: 'personal_or_opinion' });
  assert.match(no, /不需要联网/);
  const unavailable = triggers.planDirective({ need: true, unavailable: true });
  assert.match(unavailable, /没有可用的联网搜索/);
});
