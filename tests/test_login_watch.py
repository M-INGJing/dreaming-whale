# -*- coding: utf-8 -*-
"""login_watch 状态机：登录窗/主窗切换时的告警与恢复。"""

import json
import os
import sys
import tempfile
import unittest

BRIDGE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BRIDGE, 'bridge'))

import login_watch  # noqa: E402


def _win(width):
    return [(1, '微信', (0, 0, width, 500), 100)]


class LoginWatchTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='whale-login-watch-')
        self.msgs = []
        self._orig_windows = login_watch._wechat_windows

    def tearDown(self):
        login_watch._wechat_windows = self._orig_windows

    def _watch(self):
        return login_watch.LoginWatch(self.root, self.msgs.append)

    def _alerts(self):
        d = os.path.join(self.root, 'data', 'alerts')
        return os.listdir(d) if os.path.isdir(d) else []

    def test_startup_login_window_alerts(self):
        login_watch._wechat_windows = lambda: _win(296)
        w = self._watch()
        self.assertFalse(w.poll())
        self.assertTrue(any('登录态丢失' in m for m in self.msgs))
        self.assertEqual(len(self._alerts()), 1)

    def test_startup_logged_in_silent(self):
        login_watch._wechat_windows = lambda: _win(864)
        w = self._watch()
        self.assertTrue(w.poll())
        self.assertEqual(self.msgs, [])
        self.assertEqual(self._alerts(), [])

    def test_transition_to_login_alerts_once(self):
        login_watch._wechat_windows = lambda: _win(864)
        w = self._watch()
        w.poll()
        login_watch._wechat_windows = lambda: _win(296)
        self.assertFalse(w.poll())
        first = len(self._alerts())
        self.assertFalse(w.poll())          # 10 分钟内去重
        self.assertEqual(len(self._alerts()), first)
        self.assertEqual(sum('登录态丢失' in m for m in self.msgs), 1)

    def test_recovery_logs(self):
        login_watch._wechat_windows = lambda: _win(296)
        w = self._watch()
        w.poll()
        login_watch._wechat_windows = lambda: _win(864)
        self.assertTrue(w.poll())
        self.assertTrue(any('已恢复' in m for m in self.msgs))

    def test_webhook_config_is_read(self):
        with open(os.path.join(self.root, 'config.json'), 'w', encoding='utf-8') as f:
            json.dump({'alerts': {'loginLostWebhook': 'http://127.0.0.1:9/hook'}}, f)
        w = self._watch()
        self.assertEqual(w.webhook, 'http://127.0.0.1:9/hook')

    def test_login_assist_is_off_by_default(self):
        self.assertFalse(self._watch().auto_assist)

    def test_login_assist_can_be_enabled(self):
        with open(os.path.join(self.root, 'config.json'), 'w', encoding='utf-8') as f:
            json.dump({'wechat': {'loginAssist': True}}, f)
        self.assertTrue(self._watch().auto_assist)


if __name__ == '__main__':
    unittest.main()
