'use strict';

/**
 * 她的一天：骨架日程 / 当前时段 / 事件 / 收尾归档。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const life = require('../src/services/life');

function tmpConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-life-'));
  return { paths: { dataDir }, life: { travelEveryWeeks: 3 } };
}

test('骨架日程：每天有时段、醒/睡时间、周末标记', () => {
  const config = tmpConfig();
  const monday = new Date(2026, 11, 7, 10, 0, 0); // 周一
  const day = life.skeleton(config, monday);
  assert.equal(day.weekday, '周一');
  assert.equal(day.kind, 'workday');
  assert.ok(day.blocks.length >= 5);
  assert.ok(day.wake);
  assert.ok(day.sleep);
  assert.ok(day.blocks.some((b) => b.stage), '工作日要有创作阶段');
  const sat = life.skeleton(config, new Date(2026, 11, 12, 10, 0, 0));
  assert.equal(sat.kind, 'weekend');
});

test('当前时段：跨零点的睡眠 block 也能命中', () => {
  const day = {
    blocks: [
      { start: '23:30', end: '00:30', activity: '洗澡、睡', place: '家', mood: '困' },
      { start: '09:00', end: '11:30', activity: '写大纲', place: '书桌', mood: '专注' },
    ],
  };
  const midnight = new Date(2026, 11, 7, 0, 10, 0);
  assert.equal(life.currentBlock(day, midnight).activity, '洗澡、睡');
  const morning = new Date(2026, 11, 7, 10, 0, 0);
  assert.equal(life.currentBlock(day, morning).activity, '写大纲');
  const noon = new Date(2026, 11, 7, 12, 0, 0);
  assert.equal(life.currentBlock(day, noon), null);
});

test('ensureDay 落盘，blockFor 输出【你现在】', () => {
  const config = tmpConfig();
  const now = new Date(2026, 11, 7, 10, 0, 0);
  const day = life.ensureDay(config, now);
  assert.ok(fs.existsSync(life.dayPath(config, now)));
  assert.equal(life.loadDay(config, now).date, day.date);
  const block = life.blockFor(config, now);
  assert.match(block, /【你现在】/);
});

test('recordEvent 去重，eventsToday 能读回', () => {
  const config = tmpConfig();
  const now = new Date(2026, 11, 7, 10, 0, 0);
  assert.equal(life.recordEvent(config, '第7集大纲定了', now, 'chat'), true);
  assert.equal(life.recordEvent(config, '第7集大纲定了', now, 'chat'), false, '重复的不要记');
  const events = life.eventsToday(config, now);
  assert.deepEqual(events, ['第7集大纲定了']);
});

test('closeDay：写摘要 + 归档标记 + self-card 事件', () => {
  const config = tmpConfig();
  const now = new Date(2026, 11, 7, 10, 0, 0);
  life.ensureDay(config, now);
  life.recordEvent(config, '第7集粗剪过了', now, 'life');
  const out = life.closeDay(config, now);
  assert.equal(out.ok, true);
  assert.match(out.summary, /第7集粗剪过了/);
  const day = life.loadDay(config, now);
  assert.equal(day.status, 'closed');
  const rows = fs.readFileSync(life.summariesPath(config), 'utf8');
  assert.match(rows, /第7集粗剪过了/);
  const card = JSON.parse(fs.readFileSync(path.join(config.paths.dataDir, 'memory', 'self-card.json'), 'utf8'));
  assert.ok(card.events.some((e) => String(e.text).includes('第7集粗剪过了')));
});

test('recentBlock 拼最近生活摘要', () => {
  const config = tmpConfig();
  const now = new Date(2026, 11, 7, 10, 0, 0);
  life.ensureDay(config, now);
  life.recordEvent(config, '今天定了火锅店选题', now, 'life');
  life.closeDay(config, now);
  const block = life.recentBlock(config, 3);
  assert.match(block, /【你最近的生活】/);
  assert.match(block, /火锅店选题/);
});

test('closeDay 同时写月度归档', () => {
  const config = tmpConfig();
  const now = new Date(2026, 11, 7, 10, 0, 0);
  life.ensureDay(config, now);
  life.recordEvent(config, '第7集分镜画完了', now, 'life');
  life.closeDay(config, now);
  const monthFile = path.join(config.paths.dataDir, 'life', '2026-12.md');
  assert.ok(fs.existsSync(monthFile));
  assert.match(fs.readFileSync(monthFile, 'utf8'), /第7集分镜画完了/);
});

test('旅行模板有多种（小镇/海边/山里/看展）', () => {
  const themes = life.TRAVEL_TEMPLATES.map((t) => t.theme);
  assert.ok(life.TRAVEL_TEMPLATES.length >= 3);
  assert.equal(new Set(themes).size, themes.length, '模板主题不要重复');
  for (const t of life.TRAVEL_TEMPLATES) assert.ok(t.blocks.length >= 5);
});

test('月底 close 生成月度归档小结', () => {
  const config = tmpConfig();
  const day = new Date(2026, 11, 31, 22, 0, 0); // 12-31
  life.ensureDay(config, day);
  life.recordEvent(config, '跨年前把第1集发了', day, 'life');
  const out = life.closeDay(config, day);
  assert.equal(out.monthSummary, '2026-12');
  const file = path.join(config.paths.dataDir, 'life', '2026-12-summary.md');
  assert.ok(fs.existsSync(file));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /2026-12 月度归档/);
  assert.match(text, /跨年前把第1集发了/);
});
