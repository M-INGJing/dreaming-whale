'use strict';

/**
 * 已知事实/已问问题：同一件事一晚上别问三遍。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const knownFacts = require('../src/services/knownFacts');

const BASE = new Date(2026, 11, 11, 21, 20).getTime();
const at = (min) => BASE + min * 60 * 1000;

function hist(rows) {
  return rows.map(([min, role, text]) => ({ role, text, ts: at(min) }));
}

test('12-11 场景：东北菜/酱骨头合并成一条，晚上吃啥了记为已问', () => {
  const rows = hist([
    [0, 'user', '晚上吃东北菜'],
    [1, 'assistant', '东北菜好啊，铁锅炖那种吗'],
    [2, 'user', '还有酱骨头，红油裹得挺足'],
    [10, 'assistant', '那盘凉拌的看着也带劲'],
    [34, 'assistant', '晚上吃啥了'],
    [35, 'user', '东北菜啊，刚说了'],
  ]);
  const out = knownFacts.collect(rows, { now: at(40), hours: 6 });
  assert.equal(out.facts.length, 1, '同一类只留一条');
  assert.match(out.facts[0].text, /东北菜/);
  assert.match(out.facts[0].text, /酱骨头/);
  const asked = out.asked.find((q) => /吃啥/.test(q.text));
  assert.ok(asked, '应认出「晚上吃啥了」是问过的');
  assert.match(asked.answer, /东北菜/);
  assert.match(out.block, /别再问第二遍/);
  assert.match(out.block, /已经问过/);
});

test('问句、表情、语气词不进事实', () => {
  const rows = hist([
    [0, 'user', '吃了吗'],
    [1, 'user', '哈哈哈哈'],
    [2, 'user', '嗯'],
    [3, 'user', '😭😭'],
    [4, 'user', '今天上班'],
  ]);
  const out = knownFacts.collect(rows, { now: at(5) });
  const texts = out.facts.map((f) => f.text).join(' ');
  assert.doesNotMatch(texts, /吃了吗/);
  assert.doesNotMatch(texts, /哈哈/);
  assert.match(texts, /今天上班/);
});

test('不同类分别保留（吃饭 + 工作）', () => {
  const rows = hist([
    [0, 'user', '中午吃面'],
    [1, 'user', '下午一直在上班，忙死了'],
  ]);
  const out = knownFacts.collect(rows, { now: at(2) });
  const buckets = out.facts.map((f) => f.bucket).sort();
  assert.deepEqual(buckets, ['eat', 'work']);
});

test('窗口外的事实不算；关掉时返回空块', () => {
  const rows = hist([
    [-600, 'user', '昨天吃了火锅'],
    [0, 'user', '今天上班'],
  ]);
  const out = knownFacts.collect(rows, { now: at(1), hours: 6 });
  assert.equal(out.facts.some((f) => /火锅/.test(f.text)), false);
  assert.equal(knownFacts.collect(rows, { now: at(1), enabled: false }).block, '');
});

test('没有可用内容时不生成块', () => {
  const out = knownFacts.collect([], { now: BASE });
  assert.equal(out.block, '');
  assert.equal(out.facts.length, 0);
});
