'use strict';

/**
 * 她自己的自述入档：换一个会话，也要记得自己吃了啥/在干嘛。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const selfFacts = require('../src/services/selfFacts');
const life = require('../src/services/life');
const { recordSelfFacts } = require('../src/pipeline/chat');

function tmpConfig(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-self-'));
  return {
    paths: { dataDir: path.join(root, 'data') },
    life: { enabled: true, ...(extra.life || {}) },
    ...extra,
  };
}

test('抽第一人称的事实（吃了/在/去了），去掉主语和时间词', () => {
  assert.deepEqual(selfFacts.extract('晚上我吃了酸菜鱼，你呢'), ['吃了酸菜鱼']);
  assert.deepEqual(selfFacts.extract('我在剪片子'), ['在剪片子']);
  assert.deepEqual(selfFacts.extract('我中午吃了面'), ['吃了面']);
  assert.deepEqual(selfFacts.extract('中午就随便吃了碗面，你呢'), ['吃了碗面'], '没有「我」也要认');
  assert.deepEqual(selfFacts.extract('现在在剪片子'), ['在剪片子']);
  assert.deepEqual(selfFacts.extract('吃了，酸菜鱼'), ['吃了酸菜鱼'], '跨逗号接宾语');
  assert.deepEqual(selfFacts.extract('你这么晚还在上班啊，加班还是值夜班？'), [], '说的是对方');
  assert.deepEqual(selfFacts.extract('他吃了面'), [], '说的是别人');
});

test('问句、否定、泛指不抽', () => {
  assert.deepEqual(selfFacts.extract('你觉得我该吃啥'), []);
  assert.deepEqual(selfFacts.extract('我没吃呢'), []);
  assert.deepEqual(selfFacts.extract('我一会儿去看看'), []);
  assert.deepEqual(selfFacts.extract('你想吃啥？'), []);
});

test('自述写进 life 当天事件，同一条不重复入档', () => {
  const config = tmpConfig();
  const now = new Date();
  assert.equal(recordSelfFacts(config, '晚上我吃了酸菜鱼，你呢', 'private', now), 1);
  assert.equal(recordSelfFacts(config, '晚上我吃了酸菜鱼，你呢', 'private', now), 0, '重复不再写');
  const block = life.blockFor(config, now);
  assert.match(block, /吃了酸菜鱼/);
});

test('群聊不写；chatWriteBack=false 不写', () => {
  const config = tmpConfig();
  const now = new Date();
  assert.equal(recordSelfFacts(config, '我在剪片子', 'group', now), 0);
  const off = tmpConfig({ life: { chatWriteBack: false } });
  assert.equal(recordSelfFacts(off, '我在剪片子', 'private', now), 0);
});

test('短回答补全：问「晚饭吃的啥」，答「炒饭吧」也记成吃了炒饭', () => {
  assert.deepEqual(selfFacts.extract('炒饭吧 记不太清了', { prompt: '晚饭吃的啥' }), ['吃了炒饭']);
  assert.deepEqual(selfFacts.extract('酸菜鱼，吃得挺满足', { prompt: '你晚饭吃的啥' }), ['吃了酸菜鱼']);
  assert.deepEqual(selfFacts.extract('炒饭吧 记不太清了'), [], '没有问句上下文不补');
  assert.deepEqual(selfFacts.extract('记不太清了', { prompt: '晚饭吃的啥' }), []);
});

test('recordSelfFacts 带上一句问题，短回答会进 life', () => {
  const config = tmpConfig();
  const now = new Date();
  assert.equal(recordSelfFacts(config, '炒饭吧 记不太清了', 'private', now, null, '晚饭吃的啥'), 1);
  const block = life.blockFor(config, now);
  assert.match(block, /吃了炒饭/);
});

test('同一顿饭先说的算：已有吃了酸菜鱼，后来的炒饭不再改口', () => {
  const config = tmpConfig();
  const now = new Date();
  assert.equal(recordSelfFacts(config, '吃了，酸菜鱼', 'private', now), 1);
  assert.equal(recordSelfFacts(config, '炒饭吧', 'private', now, null, '晚饭吃的啥'), 0);
  const block = life.blockFor(config, now);
  assert.match(block, /吃了酸菜鱼/);
  assert.doesNotMatch(block, /吃了炒饭/);
});
