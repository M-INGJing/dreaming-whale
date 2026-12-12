'use strict';

/**
 * 她自己的「今天干了什么」自述抽取。
 *
 * 现场（12-11）：她在和 shicm 的聊天里说过「吃了，酸菜鱼」，但换一个新对话问
 * 「你今天吃啥了」，她完全不记得——因为那句话只存在那个会话的 messages 里，
 * 新会话看不到。life 的【今天】只记了剧情事件（发布/复盘）。
 *
 * 从她的回复里抽具体动作（吃了/喝了/在/去了/买了…），写进 life 当天事件，
 * 这样任何会话的【今天】都能看到。
 *
 * 只认「她自己的」句子：带 你/他/她 的、问句、以及「这么晚还在上班啊」这种
 * 省略主语但明显在说对方的，都不算。
 */

const VERB_PATTERN = '(吃了|喝了|啃了|煮了|烤了|点了|买了|去了|扒了|在吃|在喝|在做|收拾了|洗了|在|去)';

const BAD_CAPTURE = /^(你|他|她|它|什么|啥|吗|呢|谁|哪|不知道|不清楚|不|没|别|随便|一会儿|看看|说说)/;
const NOISE_WORDS = /(随便|不知道|不清楚|没啥|没什么|要不|行吧|算了)/;
const SINGLE_VERB_OK = /(我|现在|正在|今天|早上|中午|下午|晚上|夜里|刚|刚刚|就|也|才|还|先)$/;
const TIME_START = /^(今天|早上|中午|下午|晚上|夜里|凌晨|刚刚|刚才|刚)/;
const FOOD_QUESTION = /(吃|饭|菜|餐)/;
const FOOD_ASK = /(啥|什么|什么了|啥了|了吗|了没|吃什么)/;
const FOOD_WORD = /(炒饭|米饭|饭|面|粉|饺子|包子|火锅|烧烤|麻辣烫|米线|汉堡|披萨|粥|汤|菜|肉|鱼|鸡|外卖|食堂|麻辣香锅|盖饭|拌饭)/;
const FORGET_RE = /(记不太清|忘了|不记得|想不起|说不清)/;
const SECOND_PERSON = /(你|您|他|她|它|你们|他们|她们)/;

function clean(s) {
  return String(s || '')
    .replace(/^[，、,：:\s]+/, '')
    .replace(/[~～…]+$/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function tailAfter(rest) {
  const head = String(rest || '').split(/[。！？；;\n]/)[0];
  const parts = head.split(/[，,]/);
  let acc = '';
  for (const part of parts) {
    const seg = clean(part);
    if (!seg) continue;
    if (SECOND_PERSON.test(seg) || /^(吗|呢|吧|啊|哦|呀|哈)/.test(seg)) break;
    acc += (acc ? '，' : '') + seg;
    if (acc.length >= 24) break;
  }
  return clean(acc).slice(0, 24);
}

function sentenceList(text) {
  return String(text || '')
    .split(/[。！!？?；;\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 短回答补全：问「晚饭吃的啥」→ 只答「炒饭吧」也要记成「吃了炒饭」。 */
function foodAnswer(text) {
  // 只取第一个短句：「酸菜鱼，吃得挺满足」→「酸菜鱼」
  let s = String(text || '').split(/(记不太清|忘了|不记得|想不起|说不清)/)[0];
  s = s.split(/[，。！？；;.\n]/)[0];
  s = clean(s);
  s = s.replace(/^(就|随便|好像|大概|可能|应该)/, '').replace(/(吧|呢|啊|呀|哦|了|的|呗|嘛|哈)+$/g, '').trim();
  if (!s || s.length > 12) return '';
  if (/^(不|没|别)/.test(s)) return '';
  if (!FOOD_WORD.test(s)) return '';
  return s;
}

/**
 * @param {string} text 她这一轮说出去的话
 * @param {{prompt?:string}} [opts] prompt=对方上一句（用于短回答补全）
 * @returns {string[]} 0~2 条自述事实（动词+宾语，可直接进 life 事件）
 */
function extract(text, opts = {}) {
  const source = String(text || '');
  if (!source) return [];
  const out = [];
  for (const sentence of sentenceList(source)) {
    const hasMe = /我/.test(sentence);
    const timeStart = TIME_START.test(sentence);
    const firstRe = new RegExp(VERB_PATTERN);
    const first = firstRe.exec(sentence);
    const verbAtStart = Boolean(first && first.index <= 1);
    // 动词前的主语是别人（「你这么晚还在上班啊」「他吃了面」）→ 不是她的自述
    const prefix = first ? sentence.slice(0, first.index) : '';
    if (prefix && SECOND_PERSON.test(prefix) && !/我/.test(prefix)) continue;
    if (!hasMe && !timeStart && !(verbAtStart && sentence.length <= 16)) continue;

    const re = new RegExp(VERB_PATTERN, 'g');
    let m;
    while ((m = re.exec(sentence)) !== null) {
      const verb = m[1];
      const before = sentence.slice(Math.max(0, m.index - 4), m.index);
      if ((verb === '在' || verb === '去') && !(SINGLE_VERB_OK.test(before) || timeStart)) continue;
      const rest = sentence.slice(m.index + verb.length);
      const tail = tailAfter(rest);
      if (!tail) continue;
      if (BAD_CAPTURE.test(tail) || NOISE_WORDS.test(tail)) continue;
      const fact = clean(verb + tail);
      if (!fact || fact.length < 2) continue;
      if (!out.includes(fact)) out.push(fact);
      if (out.length >= 2) return out;
    }
  }
  // 短回答补全：对方问「吃的啥」，她只答「炒饭吧」
  if (!out.length) {
    const prompt = String(opts.prompt || '');
    if (FOOD_QUESTION.test(prompt) && FOOD_ASK.test(prompt)) {
      const food = foodAnswer(text);
      if (food) out.push('吃了' + food);
    }
  }
  return out;
}

module.exports = { extract, foodAnswer };
