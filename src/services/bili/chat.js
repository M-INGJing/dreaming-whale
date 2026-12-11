'use strict';

/**
 * 聊天里注入的 B 站相关块（都放在最后一条 user 消息里，不塞 system）：
 *  1) 日记摘要：只在问「今天看了啥」时出现（P2.5）；
 *  2) 评论区说话习惯：打开 B 站开关时一直可注入，但最多 3 条、明确写「别堆砌」。
 *
 * 任何一块都不改人设、不改记忆；关掉 features.bili 时整块为空。
 */

const features = require('../../infra/features');
const digest = require('./digest');
const outbox = require('./outbox');
const style = require('./style');
const weekly = require('./weekly');

/** 最近几条分享到底发没发出去：她得知道，才不会说「刚发了」。 */
function shareLiveBlock(config, now = new Date()) {
  try {
    const items = outbox.readOutbox(config) || [];
    const cutoff = now.getTime() - 48 * 3600 * 1000;
    const recent = items.filter((it) => it && Number(it.at || 0) >= cutoff).slice(-6).reverse();
    if (!recent.length) return '';
    // 同一个视频可能同时发给私聊和群：按 bvid 合并成一行，避免同一件事报两遍
    const merged = new Map();
    for (const it of recent) {
      const key = String(it.bvid || it.title || it.id || '');
      if (!key) continue;
      const prev = merged.get(key);
      const ts = Number(it.at) || 0;
      if (!prev) {
        merged.set(key, { bvid: key, title: it.title, ts, statuses: new Set([it.status]), targets: new Set([it.chatType]) });
      } else {
        prev.statuses.add(it.status);
        prev.targets.add(it.chatType);
        prev.ts = Math.max(prev.ts, ts);
        if (!prev.title && it.title) prev.title = it.title;
      }
    }
    const lines = ['【B站分享实况】'];
    for (const it of [...merged.values()].slice(0, 3)) {
      const d = new Date(it.ts || Date.now());
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const status = it.statuses.has('sent') ? '已发出'
        : it.statuses.has('failed') ? '发送失败'
          : it.statuses.has('pending') ? '还没发出（排队/等重试）' : '正在发';
      const where = it.targets.has('group') && it.targets.has('private') ? '（私聊+群）'
        : it.targets.has('group') ? '（群）' : '（私聊）';
      lines.push(`- ${hm} ${status}${where}${it.title ? '：' + String(it.title).slice(0, 26) : ''}`);
    }
    lines.push('- 只有「已发出」才算发过；「发送失败」就坦白说没发出去，别对对方说「刚发了」。');
    return lines.join('\n');
  } catch {
    return '';
  }
}

function blocks(config, text, now = new Date()) {
  if (!features.isOn(config, 'bili')) return '';
  const parts = [];
  try {
    const d = digest.blockFor(config, text, now);
    if (d) parts.push(d);
  } catch { /* 日记读不出来不影响回复 */ }
  try {
    const w = weekly.blockFor(config, now);
    if (w) parts.push(w);
  } catch { /* 周小结读不出来不影响回复 */ }
  try {
    const s = style.blockFor(config, now);
    if (s) parts.push(s);
  } catch { /* 风格读不出来不影响回复 */ }
  try {
    const live = shareLiveBlock(config, now);
    if (live) parts.push(live);
  } catch { /* 分享实况读不出来不影响回复 */ }
  return parts.join('\n\n');
}

module.exports = { blocks, shareLiveBlock, digest, style, weekly };
