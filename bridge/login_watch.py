# -*- coding: utf-8 -*-
"""微信登录态看门狗（只告警，绝不自动登录）。

背景（2026-12-04）：微信被风控强制重新登录后，桥接先是在 UIA 上反复失败，
随后进程崩溃；人不在电脑前时只能事后从日志发现。

做法：心跳里只看窗口尺寸——登录窗约 296~330 宽，正常主窗 >= 700 宽。
检测到「主窗变登录窗」时：
  1. 写一条 ERROR 日志（只写一次，10 分钟去重）；
  2. 落盘 data/alerts/login-lost-<时间>.json，方便事后排查；
  3. 如果 config.json 配了 alerts.loginLostWebhook，POST 一条 JSON。
恢复登录后写一条恢复日志。

2026-12-19 用户明确要求：**不要自动登录微信，只允许在用户要求时再登录。**
所以这里只告警、不点任何按钮；`bridge/login_assist.py` 保留为人工工具，
只有用户明确要求时才运行（不会由看门狗/桥接自动调用）。

只读窗口信息，不碰微信进程内存。
"""

from __future__ import annotations

import json
import os
import time

LOGIN_WINDOW_MAX_WIDTH = 500    # 登录窗 296~330；主窗 864 左右
ALERT_DEBOUNCE_SEC = 600        # 10 分钟内不重复告警


def _wechat_windows():
    """返回 [(hwnd, title, rect, pid)]，找不到返回空列表。"""
    try:
        import win32gui
        import win32process
    except Exception:
        return []
    out = []

    def _cb(hwnd, _):
        try:
            title = win32gui.GetWindowText(hwnd) or ''
            if title in ('微信', 'Weixin') and win32gui.IsWindowVisible(hwnd):
                rect = win32gui.GetWindowRect(hwnd)
                pid = win32process.GetWindowThreadProcessId(hwnd)[1]
                out.append((hwnd, title, rect, pid))
        except Exception:
            pass
        return True

    try:
        win32gui.EnumWindows(_cb, None)
    except Exception:
        return []
    return out


def _load_config(root):
    """只读告警 webhook；不再读取/支持自动登录开关。"""
    try:
        with open(os.path.join(root, 'config.json'), encoding='utf-8') as f:
            cfg = json.load(f)
    except Exception:
        return ''
    alerts = cfg.get('alerts') or {}
    return str(alerts.get('loginLostWebhook') or '')


class LoginWatch:
    def __init__(self, root, log):
        self.root = root
        self.log = log
        self.webhook = _load_config(root)
        self.state = None          # True=已登录；False=掉线；None=未知
        self.last_alert = 0.0
        self.alert_dir = os.path.join(root, 'data', 'alerts')

    def _alert(self, reason, detail):
        now = time.time()
        if now - self.last_alert < ALERT_DEBOUNCE_SEC:
            return
        self.last_alert = now
        try:
            os.makedirs(self.alert_dir, exist_ok=True)
            name = time.strftime('login-lost-%Y%m%d-%H%M%S.json')
            path = os.path.join(self.alert_dir, name)
            with open(path, 'w', encoding='utf-8') as f:
                json.dump({'at': time.strftime('%Y-%m-%d %H:%M:%S'),
                           'reason': reason, 'detail': detail},
                          f, ensure_ascii=False, indent=2)
        except Exception:
            pass
        try:
            self.log('!! 微信登录态丢失：%s（%s）——请重新登录，桥接会停止发送；不会自动登录，需要时人工处理或明确要求后再登录' % (reason, detail))
        except Exception:
            pass
        if self.webhook:
            try:
                import urllib.request
                body = json.dumps({'event': 'wechat-login-lost',
                                   'reason': reason, 'detail': detail}).encode('utf-8')
                req = urllib.request.Request(
                    self.webhook, data=body,
                    headers={'Content-Type': 'application/json'})
                urllib.request.urlopen(req, timeout=5).close()
            except Exception:
                pass

    def poll(self):
        """每次心跳调用一次；返回 True=已登录 / False=掉线 / None=没看到窗口。只观察，不点击。"""
        wins = _wechat_windows()
        if not wins:
            return self.state
        main = max(wins, key=lambda w: (w[2][2] - w[2][0]) * (w[2][3] - w[2][1]))
        width = main[2][2] - main[2][0]
        logged_in = width >= LOGIN_WINDOW_MAX_WIDTH
        if self.state is None:
            self.state = logged_in
            if not logged_in:
                self._alert('启动时检测到微信登录窗', '最宽窗口只有 %dpx（正常主窗 >=700px）' % width)
        elif self.state and not logged_in:
            self.state = False
            self._alert('检测到微信登录窗', '最宽窗口只有 %dpx（正常主窗 >=700px）' % width)
        elif not self.state and logged_in:
            self.state = True
            try:
                self.log('微信登录态已恢复（主窗宽 %dpx），可以继续发送' % width)
            except Exception:
                pass
        return self.state
