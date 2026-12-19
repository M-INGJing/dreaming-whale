# -*- coding: utf-8 -*-
"""断线期间漏回消息的「补回」纯逻辑（便于离线测试）。

背景（2026-12-19）：微信被风控要求重新登录，桥接在 14:41~14:48 之间发不出消息，
而监听线程直到 14:48 才读到 14:42/14:43 的两条消息，按 `staleAfterSec` 当成过期消息
直接丢了——用户看到的就是「又不回消息了」。

补回规则（保守）：
  * 只看最近 `catchUpSec` 秒内的消息；
  * 只看已经过了 `minAge`（默认 staleAfterSec+15s）的——太新的交给正常监听，避免重复回；
  * 必须是别人发的；消息之后数据库里没有自己的回复（说明确实没回出去）；
  * 跳过公众号 / 系统会话；同一会话按时间升序；已补过的 id 记在 data/bridge-catchup.json。
"""
from __future__ import annotations

SKIP_CHATS = {
    'filehelper', 'weixin', 'brandsessionholder', 'floatbottle',
    'medianote', 'newsapp', 'notifymessage', 'weibo', 'qqmail',
}
SKIP_PREFIXES = ('gh_',)


def chat_key(username, msg):
    """一条消息在补回台账里的唯一键。"""
    return '%s:%s:%s' % (
        username or '',
        (msg or {}).get('shard') or '',
        (msg or {}).get('local_id'),
    )


def is_skippable_chat(username):
    u = str(username or '').strip()
    if not u:
        return True
    if u in SKIP_CHATS:
        return True
    return u.startswith(SKIP_PREFIXES)


def select_missed(chats, self_wxid, cutoff, done=None, upper=None):
    """从各会话最近消息里挑出「漏回」的。

    chats: [(username, rows)]，rows 为该会话最近消息（顺序不限，来自 WeChatDB.get_messages）。
    cutoff: 只补 create_time >= cutoff 的（窗口起点）。
    upper: 只补 create_time <= upper 的（窗口终点，留出 minAge 给正常监听，避免重复）。
    done: 已补过的 chat_key 集合。
    返回带 username 的消息 dict 列表，按 (create_time, key) 升序。
    """
    done_set = set(str(x) for x in (done or []))
    self_id = str(self_wxid or '')
    picked = []
    for username, rows in chats:
        u = str(username or '').strip()
        if is_skippable_chat(u):
            continue
        msgs = [m for m in (rows or []) if isinstance(m, dict)]
        if not msgs:
            continue
        self_times = [
            float(m.get('create_time') or 0) for m in msgs
            if self_id and str(m.get('sender_username') or '') == self_id
        ]
        last_self = max(self_times) if self_times else 0.0
        for m in msgs:
            ct = float(m.get('create_time') or 0)
            if not ct or ct < cutoff:
                continue
            if upper is not None and ct > upper:
                continue
            sender = str(m.get('sender_username') or '')
            if not sender or sender == self_id:
                continue
            # 数据库里在这条之后已有自己的消息 → 当时回过了，不算漏回
            if ct <= last_self:
                continue
            key = chat_key(u, m)
            if key in done_set:
                continue
            msg = dict(m)
            msg['username'] = u
            picked.append((ct, key, msg))
    picked.sort(key=lambda x: (x[0], str(x[1])))
    return [m for _ct, _k, m in picked]


def merge_done(done, new_keys, cap=300):
    """合并补回台账（去重、只留最近 cap 条）。"""
    out = []
    for k in list(done or []) + list(new_keys or []):
        s = str(k)
        if s and s not in out:
            out.append(s)
    return out[-cap:]
