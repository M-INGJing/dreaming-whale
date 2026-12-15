'use strict';

/**
 * 发送防重：2026-12-15 早上 UIA 离线时，主动搭话同一条发了两遍。
 *
 * 根因：键盘通道按完回车其实发出去了，但当时数据库 WAL 没合并成功、回读确认不到，
 * keyboard_send 返回 False；send_text 把它当“没发出去”，继续走后面的兜底通道，
 * 第二轮又调了一次键盘通道 → 同一条消息再发一遍。
 *
 * 约定：任何通道只要“回车/点击发送已经发生”，结果不确定就返回 'unconfirmed'（truthy），
 * 调用方按“已发出”记账并停止，不再重试或换通道；只有“发送前就失败”才返回 False。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const sender = fs.readFileSync(path.join(root, 'bridge', 'sender_mixin.py'), 'utf8');

function fnBody(src, name) {
  const start = src.indexOf(`def ${name}(`);
  assert.ok(start >= 0, `找不到 ${name}`);
  const rest = src.slice(start + 1);
  const m = rest.match(/\n    def /);
  return m ? src.slice(start, start + 1 + m.index) : src.slice(start);
}

const keyboard = fnBody(sender, 'keyboard_send');
const sendText = fnBody(sender, 'send_text');
const uiaSend = fnBody(sender, 'uia_send');

test('键盘通道：回车按下后 DB 没确认 → 返回 unconfirmed，而不是 False', () => {
  assert.match(keyboard, /enter_pressed = False/, '要先记“回车按没按”');
  assert.match(keyboard, /tap\(win32con\.VK_RETURN\)\s*\n\s*enter_pressed = True/, '按完发送回车后要标记 enter_pressed');
  assert.ok(keyboard.indexOf('enter_pressed = True') < keyboard.indexOf('want = str(text).strip()'), '标记要在回读确认之前');
  assert.match(keyboard, /return 'unconfirmed'/, '回车已按、DB 没确认时要返回 unconfirmed');
  assert.match(keyboard, /return 'unconfirmed' if enter_pressed else False/, '异常路径：回车按过就 unconfirmed，没按过才 False');
  assert.doesNotMatch(keyboard, /按键发了，但数据库里没确认到（可能发到了别的会话），这条按失败处理/, '不能再当失败处理');
  assert.match(keyboard, /不再换通道重发/, '日志要说明为什么不重发');
});

test('send_text：UIA 离线先试键盘；unconfirmed 按已发出处理，不能再走后面通道', () => {
  const early = sendText.slice(sendText.indexOf('if _uia_off and G.KEYBOARD_FALLBACK:'), sendText.indexOf('WHALE_UIA_GATE'));
  assert.ok(early.length > 0);
  assert.match(early, /_kres = self\.keyboard_send/);
  assert.match(early, /_kres is True/, '确认成功 → return True');
  assert.match(early, /_kres == 'unconfirmed'/, '未确认也要识别');
  const unconf = early.slice(early.indexOf("_kres == 'unconfirmed'"));
  assert.match(unconf.slice(0, 500), /return True/, 'unconfirmed 后必须立刻 return True，不能落到 UIA/OCR/后台重发');
  assert.ok(unconf.indexOf('return True') < unconf.indexOf('except Exception'), 'return True 要在 except 之前，别落进异常分支');
});

test('send_text：UIA 重试与后续键盘/OCR 都遵守“回车已按不再重发”', () => {
  assert.match(sendText, /_ures == 'unconfirmed'/, 'UIA 发送未确认要识别');
  assert.match(sendText, /_ures2 == 'unconfirmed'/, 'UIA 重激活后未确认也要识别');
  assert.match(sendText, /_kres2 == 'unconfirmed'/, '后面那次键盘兜底也要识别 unconfirmed');
  assert.match(uiaSend, /getattr\(u, '_send_attempted', False\)/, 'UIA 要认 wechatauto 的 _send_attempted');
  assert.match(uiaSend, /return 'unconfirmed'/, 'UIA 回车已投递但未确认 → unconfirmed');
  const ocr = sendText.slice(sendText.indexOf('兜底发送失败'));
  assert.ok(sendText.includes("'已尝试发送' in _rmsg"), 'OCR 要把“已尝试发送但未确认”当已发出');
  assert.ok(sendText.includes("'未确认' in _rmsg"), 'OCR 要把“未确认”当已发出');
  assert.ok(ocr.length > 0);
});

test('五个通道的 unconfirmed 分支都直接 return True（不会继续往下掉）', () => {
  const marks = [
    ["_kres == 'unconfirmed'", '提前键盘'],
    ["_ures == 'unconfirmed'", 'UIA'],
    ["_ures2 == 'unconfirmed'", 'UIA 重激活'],
    ["_kres2 == 'unconfirmed'", '后续键盘'],
    ["'已尝试发送' in _rmsg", 'OCR'],
  ];
  for (const [mark, label] of marks) {
    const i = sendText.indexOf(mark);
    assert.ok(i >= 0, `${label} 分支缺失`);
    const tail = sendText.slice(i, i + 700);
    assert.match(tail, /return True/, `${label} 的 unconfirmed 分支必须 return True`);
  }
});

test('care 循环：send_text 返回 True/未确认都算发出并回写；只有 False 才 break/退避', () => {
  const loop = fs.readFileSync(path.join(root, 'bridge', 'loop_mixin.py'), 'utf8');
  const care = loop.slice(loop.indexOf('def care_watch'));
  assert.match(care, /ok = self\.send_text\(part, name, u\)/);
  assert.match(care, /if ok is False:\s*\n\s*break/, '只有明确 False 才中断后续气泡');
  assert.match(care, /sent_ok \+= 1/, '未确认 (True) 也算发出，写回记忆并计数');
});
