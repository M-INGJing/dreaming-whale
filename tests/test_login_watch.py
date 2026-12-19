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

    def test_never_auto_assists_even_with_legacy_config_key(self):
        # 用户要求：不要自动登录微信，只允许明确要求时再登录。
        # 即使旧 config 里还留着 loginAssist=true，看门狗也只告警、不点任何按钮。
        with open(os.path.join(self.root, 'config.json'), 'w', encoding='utf-8') as f:
            json.dump({'wechat': {'loginAssist': True}}, f)
        login_watch._wechat_windows = lambda: _win(296)
        w = self._watch()
        self.assertFalse(w.poll())
        self.assertFalse(hasattr(w, 'auto_assist'))
        self.assertFalse(hasattr(w, '_maybe_assist'))
        self.assertEqual(w.webhook, '')
        self.assertEqual(len(self._alerts()), 1)
        self.assertFalse(any('登录助手' in m for m in self.msgs))

    def test_login_watch_source_has_no_auto_click_path(self):
        src_path = os.path.join(BRIDGE, 'bridge', 'login_watch.py')
        with open(src_path, encoding='utf-8') as f:
            src = f.read()
        for bad in ('assist_once', '_maybe_assist', '_run_assist', 'import login_assist', 'loginAssist'):
            self.assertNotIn(bad, src, '看门狗不能再有自动登录路径: ' + bad)


if __name__ == '__main__':
    unittest.main()
