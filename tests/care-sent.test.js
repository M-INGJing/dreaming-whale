'use strict';

/**
 * 主动搭话回写：她在主动消息里说过的话，下一轮要能记得。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const register = require('../src/http/routes/care');
const careCounter = require('../src/services/careCounter');

function makeConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-care-sent-'));
  return {
    paths: { dataDir: path.join(root, 'data') },
    care: { enabled: true, windows: ['00:00-23:59'], everyMinutes: 0, maxPerDay: 3, whitelist: ['wxid_x'] },
  };
}

function setup(config) {
  const handlers = {};
  register({
    get(p, fn) { handlers['GET ' + p] = fn; },
    post(p, fn) { handlers['POST ' + p] = fn; },
  });
  const appended = [];
  const runtime = {
    config,
    logger: { warn() {} },
    store: { appendMessage: (key, msg) => { appended.push({ key, msg }); return msg; } },
  };
  return { handlers, runtime, appended };
}

function fakeRes() {
  return {
    destroyed: false,
    writableEnded: false,
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; this.writableEnded = true; },
  };
}

function fakeReq(payload) {
  return Readable.from([Buffer.from(JSON.stringify(payload))]);
}

async function postSent(handlers, runtime, payload) {
  const res = fakeRes();
  await handlers['POST /api/care/sent'](runtime, fakeReq(payload), res);
  return { status: res.status, data: JSON.parse(res.body || '{}') };
}

test('私聊主动消息回写到 wechat:u: 并计数', async () => {
  const config = makeConfig();
  const { handlers, runtime, appended } = setup(config);
  const out = await postSent(handlers, runtime, {
    chatId: 'wxid_x', chatType: 'private', text: '今天大扫除翻出张旧票根，才想起那天展上有人递糖给我',
  });
  assert.equal(out.status, 200);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].key, 'wechat:u:wxid_x');
  assert.equal(appended[0].msg.role, 'assistant');
  assert.match(appended[0].msg.text, /递糖/);
  assert.equal(careCounter.read(config), 1);
});

test('群聊回写到 wechat:g:', async () => {
  const { handlers, runtime, appended } = setup(makeConfig());
  await postSent(handlers, runtime, { chatId: '123@chatroom', text: '群里的主动消息' });
  assert.equal(appended[0].key, 'wechat:g:123@chatroom');
});

test('缺 text 不写', async () => {
  const { handlers, runtime, appended } = setup(makeConfig());
  const out = await postSent(handlers, runtime, { chatId: 'wxid_x' });
  assert.equal(out.status, 400);
  assert.equal(appended.length, 0);
});

test('due 判断取内核计数：发了 3 条后当天不再发', async () => {
  const config = makeConfig();
  const { handlers, runtime } = setup(config);
  for (let i = 0; i < 3; i += 1) await postSent(handlers, runtime, { chatId: 'wxid_x', text: '第' + i + '条' });
  const res = fakeRes();
  const info = { url: new URL('http://x/api/care/due?last=0&sentToday=0&active=') };
  await handlers['GET /api/care/due'](runtime, {}, res, info);
  const data = JSON.parse(res.body);
  assert.equal(data.due, false);
  assert.equal(data.reason, 'daily_cap');
});
