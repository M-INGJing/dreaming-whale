'use strict';

/**
 * 已知事实 / 已问问题：压「同一件事一晚上问三遍」。
 *
 * 背景（2026-12-11 与 shicm 的对话）：21:30 对方已说晚饭东北菜、有酱骨头，
 * 她 21:47 又问「吃饭吃的啥」、21:54 再问「晚上吃啥了」。
 * 最近对话其实在上下文里，但流水账显著性不够，模型不会主动查重。
 *
 * 这里做一个纯函数：从最近 N 小时的历史里抽出
 *   1) 对方说过的事实（非问句、有信息量，按吃饭/工作/地点/睡眠/娱乐分桶去重）
 *   2) 她已经问过、对方也答过的问题（附上答案，方便她直接引用）
 * 生成一小块「已经聊过的事（别再问第二遍）」，拼到本轮提示词末尾。
 */

const care = require('./care');

const BUCKETS = [
  { key: 'eat', label: '吃饭', re: /(吃|饭|菜|外卖|食堂|火锅|烧烤|面|粉|肉|早餐|午饭|晚饭|夜宵|酱骨头|喝酒)/ },
  { key: 'work', label: '工作', re: /(上班|下班|加班|值班|公司|工作|忙|开会|出差|项目|代码)/ },
  { key: 'place', label: '地点', re: /(在家|回家|到家|路上|外面|出门|地铁|公交|楼下|公司)/ },
  { key: 'sleep', label: '睡觉', re: /(睡|困|熬夜|起床|醒了|失眠|躺)/ },
  { key: 'fun', label: '娱乐', re: /(刷|看|玩|游戏|直播|B站|b站|视频|电影|剧|番)/ },
];

const QUESTION_RE = /[?？]|(吗|呢|啥|什么|几点|哪儿|哪里|怎么|多少|谁|多久|几个)/;
const NOISE_RE = /^(哈+|嗯+|哦+|啊+|好+|行+|在|在吗|晚安|早|早安|拜拜|ok|OK|收到|1|666|……|\.\.\.)$/;
const URL_RE = /https?:\/\/\S+/g;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu;

function cleanText(raw) {
  let s = String(raw == null ? '' : raw).replace(URL_RE, '').replace(/\s+/g, ' ').trim();
  s = s.replace(EMOJI_RE, '').trim();
  return s.length > 60 ? s.slice(0, 60) : s;
}

function isQuestion(text) {
  return QUESTION_RE.test(String(text || ''));
}

function isNoise(text) {
  const s = String(text || '').replace(/[，。！!？?~～…\s]/g, '');
  if (s.length < 2) return true;
  return NOISE_RE.test(String(text || '').trim());
}

function bucketOf(text) {
  for (const b of BUCKETS) {
    if (b.re.test(text)) return b;
  }
  return null;
}

function hm(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function similar(a, b) {
  try {
    return typeof care.textSimilarity === 'function' && care.textSimilarity(a, b) >= 0.6;
  } catch {
    return false;
  }
}

function roleOf(item) {
  return String((item && (item.role || item.who)) || '').toLowerCase();
}

function normRole(item) {
  const r = roleOf(item);
  if (r === 'user' || r === '对方' || r === 'shicm') return 'user';
  if (r === 'assistant' || r === '她' || r === 'bot') return 'assistant';
  return r;
}

/**
 * @param {Array<{role:string,text:string,ts?:number}>} history 旧→新
 * @param {{now?:number,hours?:number,maxFacts?:number,maxAsked?:number,enabled?:boolean}} opts
 * @returns {{facts:Array,asked:Array,block:string}}
 */
function collect(history, opts = {}) {
  const empty = { facts: [], asked: [], block: '' };
  if (opts.enabled === false) return empty;
  const rows = Array.isArray(history) ? history : [];
  if (!rows.length) return empty;

  const now = Number(opts.now) || Date.now();
  const hours = Math.max(0.5, Math.min(48, Number(opts.hours) || 6));
  const cutoff = now - hours * 3600 * 1000;
  const maxFacts = Math.max(1, Math.min(12, Number(opts.maxFacts) || 6));
  const maxAsked = Math.max(0, Math.min(6, Number(opts.maxAsked) || 3));

  const facts = [];
  const seenBuckets = new Map();
  const asked = [];

  for (const item of rows) {
    if (!item || Number(item.ts || 0) < cutoff) continue;
    const text = cleanText(item.text);
    if (!text) continue;
    const role = normRole(item);

    if (role === 'user') {
      if (isQuestion(text) || isNoise(text)) continue;
      const bucket = bucketOf(text) || { key: 'other', label: '其他' };
      const prev = seenBuckets.get(bucket.key);
      if (prev) {
        // 同一桶只留最新一条；语义相同就保留更长的那条（细节更多）
        if (similar(prev.text, text)) {
          if (text.length > prev.text.length) prev.text = text;
          prev.ts = item.ts || prev.ts;
        } else {
          // 同一类但细节不同：拼起来（「晚上吃东北菜；还有酱骨头」）
          prev.text = `${prev.text}；${text}`.slice(0, 60);
        }
        prev.ts = Math.max(prev.ts || 0, Number(item.ts) || 0);
        continue;
      }
      const fact = { text, bucket: bucket.key, label: bucket.label, ts: Number(item.ts) || now };
      seenBuckets.set(bucket.key, fact);
      facts.push(fact);
    } else if (role === 'assistant' && maxAsked > 0) {
      if (!isQuestion(text) || isNoise(text)) continue;
      asked.push({ text, ts: Number(item.ts) || now, answer: '' });
    }
  }

  // 已问问题：最多 maxAsked 条，配上之后对方的第一条非问句回答
  const lastAsked = asked.slice(-maxAsked);
  for (const q of lastAsked) {
    const after = rows.find((m) => m && normRole(m) === 'user'
      && Number(m.ts || 0) > q.ts && Number(m.ts || 0) - q.ts <= 30 * 60 * 1000);
    if (after) {
      const a = cleanText(after.text);
      if (a && !isQuestion(a) && !isNoise(a)) q.answer = a.length > 40 ? a.slice(0, 40) : a;
    }
  }

  const keepAsked = lastAsked.filter((q) => q.answer);
  const topFacts = facts
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, maxFacts)
    .sort((a, b) => (a.ts || 0) - (b.ts || 0));
  if (!topFacts.length && !keepAsked.length) return empty;

  const lines = ['【已经聊过的事（别再问第二遍）】'];
  for (const f of topFacts) {
    lines.push(`- 对方 ${hm(f.ts)}：${f.text}`);
  }
  for (const q of keepAsked) {
    lines.push(`- 你 ${hm(q.ts)} 已经问过「${q.text}」→ 对方已答「${q.answer}」`);
  }
  lines.push('规则：吃饭/工作/在哪/几点这类事今天只问一次；已经答过的就接细节（比如酱骨头、红油），不要换个说法再问。');
  lines.push('这些是【对方】的事，不是你的：别把对方吃的东西/做的事说成自己吃的、自己做的。');
  lines.push('不要复述这份清单，也不要说「你刚才说过」；只在接话时自然用上。');

  return { facts: topFacts, asked: keepAsked, block: lines.join('\n') };
}

module.exports = { collect, cleanText, bucketOf, isQuestion, isNoise, BUCKETS };
