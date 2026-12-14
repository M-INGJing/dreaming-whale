'use strict';

/**
 * 联网搜索唯一入口。
 *
 * 三层分流（见 core/search/triggers.js）：
 *   - must：明确该搜（要求查、天气/热搜、时效/易变话题的事实询问）→ 直接搜，不问路由；
 *   - never：闲聊/情绪/私人/观点/创作/本地时间 → 直接不搜，省掉路由延迟；
 *   - auto：灰区 → LLM 路由判断 need/query/kind/fresh（带缓存）。
 *
 * 执行：
 *   - 天气（open-meteo）、热搜（微博/B站/头条）走专用源，证据注入 webText；
 *   - 通用网页搜索由 DeepSeek 官方托管搜索（deepseek_web_search）执行：这里只返回
 *     status='planned' + plan（query/fresh/site/…），由聊天层注入「必须联网核验」指令；
 *   - 带出处回答过的稳定事实写入 data/search-facts.json，同话题短时间复用（fresh=strict 不复用）；
 *   - 每日软上限 / 同话题冷却 / 每日统计在 services/searchStats.js。
 */

const web = require('../adapters/websearch');
const weather = require('../adapters/search/weather');
const router = require('../adapters/searchRouter');
const policy = require('../core/search/policy');
const triggers = require('../core/search/triggers');
const { result } = require('../core/search/result');
const { remaining, errorInfo, report, searchError } = require('../adapters/search/transport');
const stats = require('./searchStats');
const facts = require('./searchFacts');

const defaultDeps = { providers: web, places: weather, route: router.route };
// 路由缓存：按 llm 实例隔离（不同模型/不同测试 fixture 互不影响）
const ROUTER_CACHE = new WeakMap();
const ROUTER_TTL_MS = 30 * 60000;
const ROUTER_TIMEOUT_MS = 1500;
// 专用源结果缓存：按 provider 函数对象隔离（测试里的 mock 函数每次都是新对象，不会串）
const WEATHER_CACHE = new WeakMap();
const HOTLIST_CACHE = new WeakMap();
const WEATHER_TTL_MS = 10 * 60000;
const HOTLIST_TTL_MS = 5 * 60000;

/** 仅缓存 status=ok 的结果；失败/空结果下次重查。 */
async function cachedCall(store, fn, key, ttlMs, load) {
  if (typeof fn !== 'function' || !(ttlMs > 0)) return load();
  let map = store.get(fn);
  if (!map) { map = new Map(); store.set(fn, map); }
  const hit = map.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (map.size > 32) map.clear();
  const value = await load();
  if (value && value.status === 'ok') map.set(key, { value, until: Date.now() + ttlMs });
  return value;
}

/** 单轮搜索的唯一入口；只返回证据/计划，不读写会话存储或决定聊天回复。 */
async function search({ text = '', history = [], llm, config = {}, now = new Date(), signal, trace, scope = '', dataDir = '' } = {}, deps = {}) {
  const d = deps && typeof deps === 'object' ? { ...defaultDeps, ...deps } : defaultDeps;
  const providers = d.providers || web;
  const places = d.places || weather;
  const routeSearch = d.route || router.route;
  const cacheNow = typeof d.cacheNow === 'function' ? d.cacheNow : Date.now;
  const started = Date.now();
  const deadline = started + remaining({ timeoutMs: config.timeoutMs ?? 8000 });
  const controller = new AbortController();
  const attempts = [];
  let completed;
  let cooldownKey = '';
  const say = (stage, data) => report(trace, stage, data);
  const options = () => ({ deadline, timeoutMs: Math.max(0, deadline - Date.now()), signal: controller.signal, trace: say });
  const active = () => !controller.signal.aborted && Date.now() < deadline;
  const searchConfig = config || {};
  const ratio = searchConfig.proactive === false ? 'conservative' : (searchConfig.searchRatio || 'balanced');

  const finish = (value) => {
    if (completed) return completed;
    const plan = value.plan || null;
    const out = { ...value, attempts: [...attempts, ...(value.attempts || [])], elapsedMs: Date.now() - started };
    if (plan) out.plan = plan;
    out.text = resultText(out);
    completed = out;
    const outcome = out.status === 'ok' ? (out.reason === 'cached_fact' ? 'cached' : 'ok')
      : out.status === 'failed' ? 'failed'
        : out.status === 'empty' ? 'empty'
          : out.status === 'planned' ? 'planned' : 'skipped';
    try {
      stats.record({
        dataDir, now,
        plan: plan || { decision: 'auto', need: false, kind: 'none' },
        outcome, elapsedMs: out.elapsedMs,
        cooldownKey, cooldownSec: Math.max(0, Number(searchConfig.perChatCooldownSec) || 0),
      });
    } catch { /* 记账失败不影响搜索 */ }
    say('complete', {
      status: out.status, reason: out.reason,
      decision: plan ? plan.decision : '', need: plan ? Boolean(plan.need) : false,
      kind: plan ? plan.kind : '', fresh: plan ? plan.fresh : '',
      query: String((plan && plan.query) || '').slice(0, 40),
      source: plan ? plan.source : '', cached: Boolean(plan && plan.cached),
      selected: out.items.length, chars: out.text.length, elapsedMs: out.elapsedMs,
    });
    return out;
  };
  const skip = (reason, plan) => {
    say('decision', { decision: 'skip', reason, need: Boolean(plan && plan.need) });
    return finish({ ...result([], { status: 'skipped', reason }), plan });
  };

  if (searchConfig.enabled === false) {
    return skip('disabled', { decision: 'never', need: false, kind: 'none', source: 'rule', reason: 'disabled', query: '' });
  }
  text = String(text || '').trim();
  if (!text) return skip('empty_input', { decision: 'never', need: false, kind: 'none', source: 'rule', reason: 'empty_input', query: '' });
  if (signal?.aborted) {
    return finish({ ...result([], { status: 'failed', reason: 'aborted' }), plan: { decision: 'auto', need: false, kind: 'none', source: 'none', query: '' } });
  }

  const remember = (value) => {
    attempts.push(...(value.attempts || []));
  };
  const call = async (provider, fn) => {
    try { return await fn(); } catch (err) {
      const info = errorInfo(err);
      say('failed', { provider, ...info });
      return result([], { status: 'failed', reason: info.code, attempts: [{ provider, status: 'failed', code: info.code, error: info }] });
    }
  };
  const locate = async (provider, fn) => {
    try { return await fn(); } catch (err) {
      const info = errorInfo(err);
      attempts.push({ provider, status: 'failed', code: info.code, error: info });
      say('failed', { provider, ...info });
      return null;
    }
  };

  const runRouter = async () => {
    const routeStarted = Date.now();
    try {
      const r = await routeSearch(llm, text, {
        ...options(), now,
        history: typeof history === 'function' ? history() : history,
        timeoutMs: Math.min(ROUTER_TIMEOUT_MS, Math.max(0, options().timeoutMs - 40)),
      });
      attempts.push({ provider: 'router', status: r && r.failed ? 'failed' : 'ok', elapsedMs: Date.now() - routeStarted });
      return r || { failed: true, need: false };
    } catch (err) {
      say('route_failed', errorInfo(err));
      attempts.push({ provider: 'router', status: 'failed', elapsedMs: Date.now() - routeStarted });
      return { failed: true, need: false };
    }
  };
  const cachedRoute = async () => {
    const minutes = searchConfig.routerCacheMinutes === undefined ? 30 : Number(searchConfig.routerCacheMinutes);
    const ttl = Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
    const cacheable = ttl > 0 && llm && typeof llm === 'object';
    if (!cacheable) return runRouter();
    let map = ROUTER_CACHE.get(llm);
    if (!map) { map = new Map(); ROUTER_CACHE.set(llm, map); }
    const key = triggers.sanitizeQuery(text, 80).toLowerCase();
    const hit = map.get(key);
    if (hit && hit.until > cacheNow()) return hit.value;
    if (map.size > 64) map.clear();
    const value = await runRouter();
    if (value && value.failed !== true) map.set(key, { value, until: cacheNow() + (ttl || ROUTER_TTL_MS) });
    return value;
  };

  const run = async () => {
    if (!active()) throw searchError(controller.signal.aborted ? 'aborted' : 'deadline_exceeded');
    const rule = triggers.classify(text, { ratio });
    if (rule.decision === 'never') {
      return skip(rule.reason || 'not_needed', {
        decision: 'never', need: false, kind: 'none', source: 'rule',
        reason: rule.reason || 'not_needed', query: '',
      });
    }

    let route = null;
    const ruleKind = rule.kind || 'web';
    let need = false;
    let source = 'rule';
    let routeFailed = false;

    if (rule.decision === 'auto') {
      route = searchConfig.semanticRoute === false ? { failed: true, need: false } : await cachedRoute();
      routeFailed = Boolean(route && route.failed);
      const gate = policy.gate(text, searchConfig.semanticRoute);
      if (!route.need && !(routeFailed && gate.fallback)) {
        const reason = routeFailed ? 'local_not_needed' : 'router_not_needed';
        return skip(reason, { decision: 'auto', need: false, kind: 'none', source: 'router', reason, query: '' });
      }
      need = true;
      source = route.need ? 'router' : 'rule_fallback';
    } else {
      need = true;
      source = 'rule';
      // 天气需要路由帮忙取城市/时间；其余必搜不花这次路由
      if (ruleKind === 'weather' && searchConfig.semanticRoute !== false) {
        route = await cachedRoute();
      }
    }
    if (!active()) throw searchError(controller.signal.aborted ? 'aborted' : 'deadline_exceeded');
    if (!need) return skip('local_not_needed', { decision: rule.decision, need: false, kind: 'none', source, reason: 'local_not_needed', query: '' });

    const routeObj = route && !route.failed ? route : {};
    const intent = policy.intent(text, routeObj);
    // 必搜的 kind 由规则定（weather 若被天气能力判定不支持，则 intent.kind 自然是 web）
    const kind = rule.decision === 'must'
      ? (ruleKind === 'weather' ? (intent.kind || 'weather') : ruleKind)
      : (intent.kind || 'web');
    let site = routeObj.site || intent.site || rule.site || '';
    if (kind === 'hotlist') site = intent.site || site || 'toutiao';
    if (kind === 'weather') site = '';
    const maxChars = Math.max(10, Number(searchConfig.queryMaxChars) || 60);
    const rawQuery = routeObj.need && routeObj.query ? routeObj.query : text;
    const query = triggers.sanitizeQuery(rawQuery, maxChars) || triggers.sanitizeQuery(text, maxChars);
    // 用户明确要“今天/最新”时，不允许路由的 any 把时效放宽
    let fresh = 'normal';
    if (rule.fresh === 'strict') fresh = 'strict';
    else if (rule.fresh === 'any') fresh = 'any';
    else fresh = routeObj.fresh || rule.fresh || 'normal';

    // 预算闸门：只卡通用网页搜索；天气/热榜不占额度。必搜可越过每日上限与冷却。
    if (kind === 'web') {
      const gate = stats.budget({ dataDir, now, must: rule.decision === 'must', scope, query, config: searchConfig });
      if (!gate.allow) {
        return skip(gate.reason, {
          decision: rule.decision, need: false, kind: 'web', source, reason: gate.reason, query, fresh,
        });
      }
      cooldownKey = gate.key;
    }
    const planBase = { decision: rule.decision, need: true, kind, site, fresh, query, source };

    const specializedDeadline = Math.min(deadline, Date.now() + Math.floor(options().timeoutMs * 0.6));
    const specializedOptions = () => ({
      ...options(), deadline: specializedDeadline,
      timeoutMs: Math.max(0, specializedDeadline - Date.now()),
    });

    const runNative = async (plan) => {
      // 稳定事实缓存：同话题 30 分钟内查过、且不要求 strict 新鲜度 → 直接复用，不再触发搜索
      try {
        const ttlMin = searchConfig.factTtlMinutes === undefined ? 30 : Number(searchConfig.factTtlMinutes);
        if (plan.fresh !== 'strict' && ttlMin > 0 && dataDir) {
          const cached = facts.lookup(dataDir, plan.query, { now, ttlMs: ttlMin * 60000 });
          if (cached) {
            const item = {
              title: `上次联网查到的「${plan.query}」`,
              snippet: cached.text,
              url: '',
              provider: 'cache',
              publishedAt: null,
              fetchedAt: new Date(cached.at).toISOString(),
            };
            const value = result([item], { status: 'ok', reason: 'cached_fact' });
            return finish({ ...value, plan: { ...plan, need: true, kind: 'web', cached: true } });
          }
        }
      } catch { /* 缓存异常不影响搜索 */ }
      // 当前模型/渠道不支持官方托管搜索（比如换了非 flash 模型）→ 如实降级，别投“必须搜”的指令
      if (llm && typeof llm.canNativeSearch === 'function' && !llm.canNativeSearch()) {
        return skip('native_unavailable', {
          decision: plan.decision, need: false, kind: 'web', source: plan.source,
          reason: 'native_unavailable', query: plan.query, fresh: plan.fresh, unavailable: true,
        });
      }
      say('decision', {
        decision: 'native_search', query: String(plan.query || '').slice(0, 40),
        fresh: plan.fresh, site: plan.site || '', source: plan.source,
      });
      const value = result([], { status: 'planned', reason: 'native_search' });
      return finish({ ...value, plan: { ...plan, need: true, kind: 'web', native: true } });
    };

    if (kind === 'weather') {
      let city = intent.city;
      let place = null;
      let unresolvedCity = false;
      if (!city && active()) {
        const candidate = policy.cityCandidate(text);
        if (candidate && candidate.length <= 40) {
          place = await locate('geocode', () => places.geocodeCity(candidate, specializedOptions()));
          if (place) city = place.name;
          else unresolvedCity = true;
        }
      }
      if (!city && !unresolvedCity) city = String(searchConfig.city || '').trim();
      if (!city && !unresolvedCity && active()) city = await locate('ip-city', () => places.ipCity(specializedOptions())) || '';
      if (city && active()) {
        const value = await call('open-meteo', () => cachedCall(
          WEATHER_CACHE, providers.weatherResult,
          `${city}|${place ? place.latitude + ',' + place.longitude : ''}`,
          WEATHER_TTL_MS,
          () => providers.weatherResult(city, { ...specializedOptions(), ...(place ? { place } : {}) }),
        ));
        if (value.status === 'ok') {
          return finish({ ...value, plan: { ...planBase, kind: 'weather', query: query || `${city} 天气` } });
        }
        remember(value);
      }
      // 天气拿不到 → 交给官方托管搜索，不拿旧数据凑
      return runNative({ ...planBase, kind: 'web', site: '', source: planBase.source, query: triggers.sanitizeQuery(text, maxChars) || query });
    }

    if (kind === 'hotlist') {
      const target = intent.site || site || 'toutiao';
      const value = await call(target, () => cachedCall(
        HOTLIST_CACHE, providers.hotlistResult,
        `${target}|10`, HOTLIST_TTL_MS,
        () => providers.hotlistResult(target, { ...specializedOptions(), limit: 10 }),
      ));
      if (value.status === 'ok') {
        return finish({ ...value, plan: { ...planBase, kind: 'hotlist', site: target } });
      }
      remember(value);
      // 热榜失败/空 → 官方托管搜索按主题查，不跨平台拿别家榜单凑
      return runNative({ ...planBase, kind: 'web', site: '', source: planBase.source, query: triggers.sanitizeQuery(text, maxChars) || query });
    }

    return runNative(planBase);
  };

  let timer, abort;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise((_, reject) => {
        abort = () => { controller.abort(); reject(searchError('aborted')); };
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => { controller.abort(); reject(searchError('deadline_exceeded')); }, Math.max(0, deadline - Date.now()));
      }),
    ]);
  } catch (err) {
    const info = errorInfo(err);
    say('failed', info);
    return finish({ ...result([], { status: 'failed', reason: info.code }), plan: { decision: 'auto', need: false, kind: 'none', source: 'none', reason: info.code, query: '' } });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}

/** finish 里用：只有 status=ok 才拼证据文本（与原 formatResult 行为一致）。 */
function resultText(value) {
  if (!value || value.status !== 'ok') return '';
  return require('../core/search/result').formatResult(value);
}

module.exports = { search };
