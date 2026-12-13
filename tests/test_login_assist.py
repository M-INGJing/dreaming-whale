# -*- coding: utf-8 -*-
"""login_assist：登录窗判断与按钮点击的离线逻辑。"""

import os
import sys
import unittest

BRIDGE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BRIDGE, 'bridge'))

import login_assist  # noqa: E402


class LoginAssistTests(unittest.TestCase):
    def test_main_window_is_logged_in(self):
        self.assertTrue(login_assist.is_logged_in([(1, '微信', (0, 0, 864, 608), 864, 608)]))

    def test_login_window_is_not_logged_in(self):
        self.assertFalse(login_assist.is_logged_in([(1, '微信', (0, 0, 296, 388), 296, 388)]))

    def test_no_window(self):
        self.assertFalse(login_assist.is_logged_in([]))

    def test_assist_once_without_window_returns_false(self):
        orig = login_assist.find_windows
        login_assist.find_windows = lambda: []
        try:
            self.assertFalse(login_assist.assist_once(log=lambda *_: None))
        finally:
            login_assist.find_windows = orig

    def test_assist_once_when_logged_in_is_noop(self):
        orig = login_assist.find_windows
        login_assist.find_windows = lambda: [(1, '微信', (0, 0, 864, 608), 864, 608)]
        try:
            self.assertTrue(login_assist.assist_once(log=lambda *_: None))
        finally:
            login_assist.find_windows = orig

    def test_fallback_point_is_horizontally_centred_at_ratio(self):
        # 登录窗实测 rect：296x388 @ (40,20)。0.585 落在「我知道了」，0.758 落在「进入微信」。
        rect = (40, 20, 336, 408)
        self.assertEqual(login_assist.fallback_point(rect, 0.585), (188, 246))
        self.assertEqual(login_assist.fallback_point(rect, 0.758), (188, 314))
        self.assertEqual(login_assist.fallback_point(rect, 0.0), (188, 20))

    def test_button_ratios_are_ordered_and_inside_window(self):
        self.assertGreater(login_assist.ENTER_RATIO, login_assist.ACK_RATIO)
        for ratio in (login_assist.ACK_RATIO, login_assist.ENTER_RATIO):
            self.assertGreater(ratio, 0)
            self.assertLess(ratio, 1)


class _FakeUser32(object):
    """只记录调用，不真的碰鼠标。"""

    def __init__(self, cursor_ok):
        self.cursor_ok = cursor_ok
        self.events = []

    def SetCursorPos(self, x, y):
        self.events.append(('move', x, y))
        return 1 if self.cursor_ok else 0

    def mouse_event(self, flags, dx, dy, data, extra):
        self.events.append(('mouse', flags))


class ClickTests(unittest.TestCase):
    def setUp(self):
        self._orig_user32 = login_assist._user32
        self._orig_sleep = login_assist.time.sleep
        self._orig_log = login_assist._log
        login_assist.time.sleep = lambda *_: None
        login_assist._log = lambda *_: None   # 别往 data/login-assist.log 里写测试噪音
        self.logs = []

    def tearDown(self):
        login_assist._user32 = self._orig_user32
        login_assist.time.sleep = self._orig_sleep
        login_assist._log = self._orig_log

    def test_click_moves_cursor_and_presses_both_buttons(self):
        fake = _FakeUser32(cursor_ok=True)
        login_assist._user32 = lambda: fake
        self.assertTrue(login_assist._click(188, 246))
        self.assertEqual(fake.events, [('move', 188, 246), ('mouse', 0x0002), ('mouse', 0x0004)])

    def test_click_reports_failure_when_cursor_cannot_move(self):
        # 降权运行时 SetCursorPos 返回 0：不许当成点过，否则掉线自动恢复会静默失效。
        fake = _FakeUser32(cursor_ok=False)
        login_assist._user32 = lambda: fake
        self.assertFalse(login_assist._click(188, 246))
        self.assertEqual(fake.events, [('move', 188, 246)])


if __name__ == '__main__':
    unittest.main()
