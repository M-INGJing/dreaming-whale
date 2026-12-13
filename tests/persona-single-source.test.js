'use strict';

/**
 * 人格一致性 P0-2：人设本体只归 data/persona.json。
 *
 * 现状问题：config.json 里也写着 persona.name / age / job…，加载时被 data/persona.json
 * 覆盖——改它没反应，但读配置的人会以为它权威（两套年龄就是这么来的）。
 * 这里不做自动迁移（迁移会把「恢复默认」后的旧值又搬回来），只要求：
 *  1. persona.json 有值时一定以它为准；
 *  2. 两边打架要提示一次，且说清谁被忽略；
 *  3. persona.json 没写的字段，仍用 config.json 的值（不能凭空丢配置）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../src/persona/store');

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-single-'));
  const configFile = path.join(root, 'config.json');
  return { root, configFile, dataDir: path.join(root, 'data') };
}

function makeConfig({ root, configFile, dataDir }, persona = {}, logger = null) {
  return {
    paths: { root, dataDir, configFile },
    persona: { name: '鲸鲸', age: 23, job: '自由职业', ...persona },
    chat: {},
    group: {},
    __logger: logger,
  };
}

test('persona.json 有值就以它为准，config.json 的同名值只提示一次', () => {
  store.resetWarnings();
  const t = tmp();
  fs.writeFileSync(t.configFile, JSON.stringify({ persona: { name: '鲸鲸', age: 23, job: '自由职业' } }), 'utf8');
  const warns = [];
  const config = makeConfig(t, {}, { warn: (m) => warns.push(m) });

  store.apply(config, { name: '鲸小梦', age: 20, job: '大学生' });
  assert.equal(config.persona.name, '鲸小梦');
  assert.equal(config.persona.age, 20);
  assert.equal(config.persona.job, '大学生');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /已被 data\/persona\.json 覆盖/);
  assert.match(warns[0], /name（config\.json: 鲸鲸 → persona\.json: 鲸小梦）/);
  assert.match(warns[0], /age（config\.json: 23 → persona\.json: 20）/);

  // 再 apply 一次（每次写配置都会跑）不重复刷屏
  store.apply(config, { name: '鲸小梦', age: 20, job: '大学生' });
  assert.equal(warns.length, 1);

  fs.rmSync(t.root, { recursive: true, force: true });
  store.resetWarnings();
});

test('两边一致就不提示；persona.json 没写的字段仍用 config.json', () => {
  store.resetWarnings();
  const t = tmp();
  fs.writeFileSync(t.configFile, JSON.stringify({ persona: { name: '鲸鲸', age: 23, job: '自由职业', personality: '温柔' } }), 'utf8');
  const warns = [];
  const config = makeConfig(t, { personality: '温柔' }, { warn: (m) => warns.push(m) });

  // 四项都一致 → 不算冲突
  store.apply(config, { name: '鲸鲸', age: 23, job: '自由职业', personality: '温柔' });
  assert.equal(warns.length, 0, '一致就不该提示');

  // personality 只有 config.json 写了 → 仍生效，但提示一次「建议落到 persona.json」
  store.apply(config, { name: '鲸鲸', age: 23, job: '自由职业' });
  assert.equal(config.persona.personality, '温柔', 'persona.json 没写就继续用 config.json 的值');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /当前仍用 config\.json 的值/);
  assert.match(warns[0], /personality/);

  fs.rmSync(t.root, { recursive: true, force: true });
  store.resetWarnings();
});

test('personaConflicts：只报真正打架的字段', () => {
  const t = tmp();
  fs.writeFileSync(t.configFile, JSON.stringify({ persona: { name: '鲸鲸', age: 23, job: '自由职业' } }), 'utf8');
  const config = makeConfig(t);
  const out = store.personaConflicts(config, { name: '鲸鲸', age: 20, job: '自由职业' });
  assert.deepEqual(out.ignored, ['age（config.json: 23 → persona.json: 20）']);
  assert.deepEqual(out.fallback, []);
  fs.rmSync(t.root, { recursive: true, force: true });
});

test('没有 config.json 文件时不算冲突（读不到就不乱报）', () => {
  store.resetWarnings();
  const t = tmp();
  const warns = [];
  const config = makeConfig(t, {}, { warn: (m) => warns.push(m) });
  config.paths.configFile = path.join(t.root, 'not-exists.json');
  store.apply(config, { name: '鲸小梦', age: 20 });
  assert.equal(warns.length, 0);
  assert.equal(config.persona.name, '鲸小梦');
  fs.rmSync(t.root, { recursive: true, force: true });
  store.resetWarnings();
});
