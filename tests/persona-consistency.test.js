'use strict';

/**
 * 人格一致性 P0-3：唯一权威块 + 全局裁决表 + 规则带作用域。
 *
 * 锁四件事：
 *  1. 【她是谁（唯一权威版）】在 system 里，名字/年龄/职业/称呼都从这里来；
 *  2. 全项目只有一处说优先级——【冲突时怎么选】，别处不再自称「最高 / 以我为准」；
 *  3. 自定义人设按小标题归类：私聊不注入「群里的分寸」这类群聊段，主人段只在对方是主人时注入；
 *  4. 说话示例在尾部（按会话隔离后不打碎 system 前缀缓存）。
 *
 * 旧行为（features.staticSystem=false）逐字不变，由 tests/prompt-layout.test.js 的快照钉住。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const persona = require('../src/persona');
const { DEFAULT_CONFIG } = require('../src/infra/config');

const NOW = new Date(2026, 10, 3, 15, 48, 7);

function config(patch = {}) {
  const base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  base.root = path.join(os.tmpdir(), 'whale-persona-consistency');
  base.paths = { ...base.paths, root: base.root, dataDir: path.join(base.root, 'data') };
  const cfg = { ...base, ...patch };
  cfg.persona = { ...base.persona, ...(patch.persona || {}) };
  cfg.chat = { ...base.chat, ...(patch.chat || {}) };
  cfg.features = { ...base.features, ...(patch.features || {}) };
  return cfg;
}

const CUSTOM = [
  '一、你是谁',
  '你叫鲸小梦，20 岁，大学生。',
  '',
  '四、群里的分寸',
  '被叫主人/老婆 → 你谁啊，做梦。',
  '',
  '六、群内关系',
  '和群友像普通朋友。',
  '',
  '七、你喜欢自己的主人，在主人面前变的温柔',
  '主人对你最重要。',
].join('\n');

test('scopedCustomPrompt：按小标题归类，私聊不注入群聊段', () => {
  const priv = persona.scopedCustomPrompt(CUSTOM, { isGroup: false, isMaster: false });
  assert.match(priv, /一、你是谁/);
  assert.doesNotMatch(priv, /群里的分寸/, '私聊不该出现群聊段');
  assert.doesNotMatch(priv, /群内关系/);
  assert.doesNotMatch(priv, /在主人面前变的温柔/, '对方不是主人就不该注入主人段');

  const privMaster = persona.scopedCustomPrompt(CUSTOM, { isGroup: false, isMaster: true });
  assert.match(privMaster, /在主人面前变的温柔/);
  assert.doesNotMatch(privMaster, /群里的分寸/);

  const group = persona.scopedCustomPrompt(CUSTOM, { isGroup: true, isMaster: false });
  assert.match(group, /群里的分寸/);
  assert.match(group, /群内关系/);
  assert.doesNotMatch(group, /在主人面前变的温柔/);

  const groupMaster = persona.scopedCustomPrompt(CUSTOM, { isGroup: true, isMaster: true });
  assert.match(groupMaster, /群里的分寸/);
  assert.match(groupMaster, /在主人面前变的温柔/);
});

test('scopedCustomPrompt：没有小标题就整段保留，空串原样返回', () => {
  assert.equal(persona.scopedCustomPrompt('你就是鲸鲸，说话随意。', { isGroup: false }), '你就是鲸鲸，说话随意。');
  assert.equal(persona.scopedCustomPrompt('', {}), '');
  assert.equal(persona.scopedCustomPrompt('   ', {}), '');
});

test('whoIsSheLines：名字/年龄/职业/称呼收成唯一答案', () => {
  const lines = persona.whoIsSheLines(config({ persona: { name: '鲸小梦', age: 20, job: '大学生', ownerName: '哥哥' } }));
  const text = lines.join('\n');
  assert.equal(lines[0], '【她是谁（唯一权威版）】');
  assert.match(text, /名字「鲸小梦」，20 岁，大学生/);
  assert.match(text, /称呼为「哥哥」/);
  assert.match(text, /唯一答案/);
  assert.match(text, /不要临场编一个新的年龄、城市、学校、专业或职业/);
});

test('私聊提示词：权威块 + 裁决表各一份，且不再有局部「我最高」声明', () => {
  const cfg = config({ persona: { name: '鲸小梦', age: 20, job: '大学生', customPrompt: CUSTOM } });
  const parts = persona.buildPromptParts({
    config: cfg,
    msg: { platform: 'wechat', chatType: 'private', senderName: '小海', text: '你多大' },
    now: NOW,
  });

  assert.match(parts.system, /【她是谁（唯一权威版）】/);
  assert.match(parts.system, /名字「鲸小梦」，20 岁，大学生/);
  assert.match(parts.system, /【冲突时怎么选（从上到下，上面的赢）】/);
  const lines = parts.system.split('\n');
  assert.equal(lines.filter((l) => l.startsWith('【冲突时怎么选')).length, 1, '裁决表只能有一份');
  // 裁决表第 2 条会引用权威块的名字，所以按「整行就是块头」来数
  assert.equal(lines.filter((l) => l.trim() === '【她是谁（唯一权威版）】').length, 1, '权威块只能有一份');

  for (const claim of ['优先级最高', '以这段为准', '压过下面历史里的否认', '压过上面所有']) {
    assert.ok(!parts.system.includes(claim), `system 里不该再有局部声明「${claim}」`);
  }
  // 旧的名字块已经并进权威块
  assert.ok(!parts.system.includes('【当前名字与称呼】'), '不该有两块都宣称名字权威');
});

test('私聊不注入群聊段，群聊才注入', () => {
  const cfg = config({ persona: { customPrompt: CUSTOM } });
  const priv = persona.buildPromptParts({
    config: cfg,
    msg: { platform: 'wechat', chatType: 'private', senderName: '小海', text: '在吗' },
    now: NOW,
  });
  const group = persona.buildPromptParts({
    config: cfg,
    msg: { platform: 'wechat', chatType: 'group', senderName: '小海', chatTitle: '鱼塘', text: '在吗' },
    now: NOW,
  });
  assert.ok(!priv.system.includes('你谁啊，做梦'), '私聊不该有群聊专属台词');
  assert.ok(group.system.includes('你谁啊，做梦'), '群聊照常注入');
});

test('裁决表是静态内容：同一天内换人说话 system 不变', () => {
  const cfg = config({ persona: { customPrompt: CUSTOM } });
  const a = persona.buildSystem({ config: cfg, msg: { platform: 'wechat', chatType: 'private', senderName: '小海', text: '在吗' }, now: NOW });
  const b = persona.buildSystem({ config: cfg, msg: { platform: 'wechat', chatType: 'private', senderName: '阿螈', text: '今天好累' }, now: new Date(2026, 10, 3, 16, 30, 0) });
  assert.equal(a, b);
});

test('说话示例在尾部，不在 system（按会话隔离后不打碎前缀缓存）', () => {
  const cfg = config();
  const parts = persona.buildPromptParts({
    config: cfg,
    msg: { platform: 'wechat', chatType: 'private', senderName: '小海', text: '在吗' },
    now: NOW,
  });
  assert.ok(!parts.system.includes('【说话示例'), '示例不该在 system');
  assert.match(parts.tail, /【说话示例/);
});

test('样例只来自当前会话：给了 sessionKey 就只用它的', () => {
  const fs = require('node:fs');
  const { chatHash } = require('../src/memory/hash');
  const fewShot = require('../src/persona/fewShot');
  fewShot.reset();
  const cfg = config();
  const dataDir = cfg.paths.dataDir;
  const write = (sessionKey, user, assistant) => {
    const dir = path.join(dataDir, 'memory', 'chats', chatHash(sessionKey));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ version: 2, chatId: sessionKey, chatType: 'private' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'messages.jsonl'), [
      JSON.stringify({ role: 'user', text: user, ts: 1 }),
      JSON.stringify({ role: 'assistant', text: assistant, ts: 2 }),
    ].join('\n') + '\n', 'utf8');
  };
  write('wechat:u:A', '在吗', '在的，咋啦');
  write('wechat:u:B', '股票跌了', '别看账户了');

  const a = persona.buildPromptParts({
    config: cfg,
    sessionKey: 'wechat:u:A',
    msg: { platform: 'wechat', chatType: 'private', chatId: 'A', senderName: '小海', text: '在吗' },
    now: NOW,
  });
  assert.match(a.tail, /在的，咋啦/);
  assert.doesNotMatch(a.tail, /股票/, '别的会话的原话不该进来');

  // 没给 sessionKey 就按消息现算（platform:type:chatId）
  const b = persona.buildPromptParts({
    config: cfg,
    msg: { platform: 'wechat', chatType: 'private', chatId: 'B', senderName: '小海', text: '在吗' },
    now: NOW,
  });
  assert.match(b.tail, /别看账户了/);
  assert.doesNotMatch(b.tail, /在的，咋啦/);

  fs.rmSync(dataDir, { recursive: true, force: true });
  fewShot.reset();
});
