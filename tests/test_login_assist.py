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


if __name__ == '__main__':
    unittest.main()
