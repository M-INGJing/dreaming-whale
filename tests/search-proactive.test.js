'use strict';

/**
 * 联网搜索新链路：必搜/灰区分流、路由缓存、预算/冷却、事实复用、开关与工具声明。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { search } = require('../src/services/search');
const searchStats = require('../src/services/searchStats');
const searchFacts = require('../src/services/searchFacts');
const triggers = require('../src/core/search/triggers');
const { result } = require('../src/core/search/result');
const { DeepSeekClient } = require('../src/llm/client');
const { DEFAULT_CONFIG } = require('../src/infra/config');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'whale-search-pro-'));
}

function evidence(provider) {
  return result([{ title: '测试资料', snippet: '可核实的事实', url: 'https://example.test/source', provider, fetchedAt: '2026-12-14T00:00:00Z', publishedAt: null }]);
}

function fixture({ route, config = {}, dataDir } = {}) {
  const calls = { route: 0, weather: 0, hotlist: 0 };
  const sharedLlm = {};
  const deps = {
    route: async () => {
      calls.route += 1;
      if (route === 'throw') throw new Error('offline');
      return route === undefined ? { need: true, query: '测试检索', fresh: 'normal', site: '' } : route;
    },
    providers: {
      weatherResult: async () => { calls.weather += 1; return evidence('weatherResult'); },
      hotlistResult: async () => { calls.hotlist += 1; return evidence('hotlistResult'); },
    },
    places: { geocodeCity: async () => null, ipCity: async () => '' },
  };
  const run = (text, extra = {}) => search({
    text, llm: sharedLlm, dataDir: dataDir || '', scope: extra.scope || 'test-scope',
    config: { timeoutMs: 1000, dailyLimit: 200, perChatCooldownSec: 0, factTtlMinutes: 0, ...config },
    ...extra,
  }, deps);
  return { calls, deps, run };
}

test('必搜不调路由；灰区才调路由；路由 need → 返回联网计划（query/fresh/来源）', async () => {
  searchStats.reset();
  const f = fixture({ config: { searchRatio: 'balanced', factTtlMinutes: 0 } });
  const must = await f.run('查一下显卡行情');
  assert.equal(f.calls.route, 0, '明确要求查不再花一次路由');
  assert.equal(must.status, 'planned');
  assert.equal(must.reason, 'native_search');
  assert.equal(must.plan.source, 'rule');
  assert.equal(must.plan.query, '显卡行情');
  assert.equal(must.plan.need, true);

  const auto = await f.run('这个靠谱吗？');
  assert.equal(f.calls.route, 1);
  assert.equal(auto.status, 'planned');
  assert.equal(auto.plan.source, 'router');
  assert.equal(auto.plan.query, '测试检索');

  // 路由结果缓存：同一句话第二次不再调路由
  const again = await f.run('这个靠谱吗？');
  assert.equal(f.calls.route, 1, '灰区路由结果要缓存');
  assert.equal(again.plan.query, '测试检索');
});

test('路由说不需要 → 不搜并带“不用联网”提示；路由失败有关键词兜底', async () => {
  searchStats.reset();
  const f = fixture({ route: { need: false, query: '', fresh: 'normal' } });
  const no = await f.run('这个靠谱吗？');
  assert.equal(no.status, 'skipped');
  assert.equal(no.reason, 'router_not_needed');
  assert.equal(no.plan.need, false);
  assert.match(triggers.noSearchDirective(no.plan), /不需要联网/);

  // 路由挂了 + 事实词兜底（是什么）→ 仍然搜
  const f2 = fixture({ route: 'throw', config: { searchRatio: 'balanced' } });
  const fallback = await f2.run('它是什么牌子？');
  assert.equal(f2.calls.route, 1);
  assert.equal(fallback.status, 'planned');
  assert.equal(fallback.plan.source, 'rule_fallback');
  assert.equal(fallback.plan.need, true);
  assert.equal(fallback.plan.fresh, 'normal');

  // 路由挂了 + 没有兜底 → 不搜
  const f3 = fixture({ route: 'throw' });
  const local = await f3.run('这个靠谱吗？');
  assert.equal(local.status, 'skipped');
  assert.equal(local.reason, 'local_not_needed');
});

test('天气是必搜：路由说不需要也照样查天气', async () => {
  searchStats.reset();
  const f = fixture({ route: { need: false, query: '', fresh: 'normal', city: '北京' }, config: { searchRatio: 'high' } });
  const out = await f.run('北京天气怎么样');
  assert.equal(f.calls.route, 1, '天气借路由取城市/时间');
  assert.equal(f.calls.weather, 1);
  assert.equal(out.status, 'ok');
  assert.equal(out.plan.kind, 'weather');
  assert.match(out.text, /TEST|测试资料|weatherResult/);
});

test('每日软上限：自动路由的搜不到就停；必搜仍放行', async () => {
  searchStats.reset();
  const dataDir = tmpDir();
  const f = fixture({ config: { searchRatio: 'balanced', dailyLimit: 1, perChatCooldownSec: 0, factTtlMinutes: 0 }, dataDir });
  const first = await f.run('这个靠谱吗？');
  assert.equal(first.status, 'planned');
  const second = await f.run('它好用吗？');
  assert.equal(second.status, 'skipped');
  assert.equal(second.reason, 'daily_limit');
  assert.equal(second.plan.need, false);
  const must = await f.run('查一下显卡行情');
  assert.equal(must.status, 'planned', '必搜可以越过每日上限');
  const sum = searchStats.summary(dataDir);
  assert.equal(sum.totals.searches, 2, '被上限拦下的不算搜索');
});

test('同话题冷却：同一会话重复问自动搜会被拦；换会话或明确要求查不受限', async () => {
  searchStats.reset();
  const dataDir = tmpDir();
  const f = fixture({ config: { searchRatio: 'balanced', dailyLimit: 200, perChatCooldownSec: 30, factTtlMinutes: 0 }, dataDir });
  const a = await f.run('这个靠谱吗？', { scope: 'chat-a' });
  assert.equal(a.status, 'planned');
  const b = await f.run('这个靠谱吗？', { scope: 'chat-a' });
  assert.equal(b.status, 'skipped');
  assert.equal(b.reason, 'cooldown');
  const other = await f.run('这个靠谱吗？', { scope: 'chat-b' });
  assert.equal(other.status, 'planned', '别的会话不受影响');
  const must = await f.run('查一下显卡行情', { scope: 'chat-a' });
  assert.equal(must.status, 'planned', '必搜不受冷却限制');
});

test('事实复用：同话题 30 分钟内直接复用上次带出处的回答；strict 不复用', async () => {
  searchStats.reset();
  const dataDir = tmpDir();
  const facts = require('../src/services/searchFacts');
  const at = new Date(Date.now() - 10 * 60000);
  facts.remember(dataDir, { query: '显卡行情', text: '据 12 月 14 日某媒体报道，显卡均价两千多。', at });
  const f = fixture({ config: { searchRatio: 'balanced', factTtlMinutes: 30, dailyLimit: 200, perChatCooldownSec: 0 }, dataDir });
  const cached = await f.run('查一下显卡行情');
  assert.equal(cached.status, 'ok');
  assert.equal(cached.reason, 'cached_fact');
  assert.equal(cached.plan.cached, true);
  assert.equal(f.calls.route, 0);
  assert.match(cached.text, /上次联网查到的/);
  assert.match(cached.text, /显卡均价两千多/);

  // strict（今天/最新）不复用
  facts.remember(dataDir, { query: '今天显卡多少钱', text: '旧缓存', at });
  const strict = await f.run('今天显卡多少钱');
  assert.equal(strict.status, 'planned', '今天/最新必须现查');
  assert.equal(strict.plan.cached, undefined);
  assert.equal(strict.plan.fresh, 'strict');
});

test('关闭联网：直接 skipped(disabled)，不调路由也不查天气', async () => {
  searchStats.reset();
  const f = fixture({ config: { enabled: false } });
  const out = await f.run('北京天气怎么样');
  assert.equal(out.status, 'skipped');
  assert.equal(out.reason, 'disabled');
  assert.equal(f.calls.route, 0);
  assert.equal(f.calls.weather, 0);
  assert.equal(out.plan.decision, 'never');
});

test('websearch.enabled=false 时连官方托管工具都不声明；开着才声明', () => {
  const base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  base.provider = 'deepseek';
  base.paths = { settingsFile: path.join(tmpDir(), 'settings-none.json') };
  const mk = (websearch) => new DeepSeekClient({
    logger: null,
    config: {
      ...base,
      deepseek: { apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:1', model: 'deepseek-flash', maxTokens: 200, thinking: false },
      websearch,
    },
  });
  const on = mk({ enabled: true, native: true });
  assert.equal(on.canNativeSearch(), true);
  assert.deepEqual(on.buildPayload({ system: 's', turns: [{ role: 'user', content: 'hi' }], webSearch: true }).tools, [{ type: 'deepseek_web_search' }]);
  const off = mk({ enabled: false, native: true });
  assert.equal(off.canNativeSearch(), false, 'enabled=false 不能还在声明搜索工具');
  assert.equal('tools' in off.buildPayload({ system: 's', turns: [{ role: 'user', content: 'hi' }], webSearch: true }), false);
  const nativeOff = mk({ enabled: true, native: false });
  assert.equal(nativeOff.canNativeSearch(), false);
});
