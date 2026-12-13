'use strict';

/**
 * 主动搭话的「今天发了几条」计数（内核侧）。
 *
 * 为什么需要：桥接的 data/care-state.json 在多进程/重启/写失败时可能丢计数，
 * 2026-12-13 实际发了 7 条、状态里却只有 1 条，maxPerDay=3 形同虚设。
 * 这里在内核收到「主动消息已发送」回写时自己记一份，due 判断取两者最大值。
 */

const fs = require('node:fs');
const path = require('node:path');

function fileOf(config) {
  const dir = (config && config.paths && config.paths.dataDir) || 'data';
  return path.join(dir, 'care-count.json');
}

function dayKey(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate());
}

function read(config, now = new Date()) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(config), 'utf8'));
    if (raw && raw.date === dayKey(now)) return Math.max(0, Number(raw.count) || 0);
  } catch { /* 没有文件/坏了就是 0 */ }
  return 0;
}

function bump(config, now = new Date()) {
  const next = read(config, now) + 1;
  try {
    const file = fileOf(config);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ date: dayKey(now), count: next }), 'utf8');
  } catch { /* 写不进去也不影响发送 */ }
  return next;
}

module.exports = { read, bump, dayKey, fileOf };
