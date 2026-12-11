"""UIA 周期检查不能另启微信实例，也不能抢前台。"""
import os
import sys
import unittest
from unittest.mock import Mock, patch
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from bridge import uia_boot as boot


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        boot._LAST_RESTORE[0] = 0

    def test_repeated_checks_without_main_window_never_launch_wechat(self):
        with patch.object(boot, 'pick_window', return_value=None), \
                patch.object(boot, 'launch_wechat') as launch, \
                patch.object(boot.subprocess, 'Popen') as popen:
            for _ in range(4):
                self.assertEqual(boot.ensure()['reason'], 'no_window')
            launch.assert_not_called()
            popen.assert_not_called()

    def test_hidden_existing_window_restored_without_process_or_foreground(self):
        win32gui = SimpleNamespace(IsWindowVisible=Mock(), IsIconic=Mock(), ShowWindow=Mock(), SetForegroundWindow=Mock())
        win32con = SimpleNamespace(SW_SHOWNOACTIVATE=4)
        win = dict(hwnd=123, pid=456, version='4.2.0.9')
        with patch.dict(sys.modules, {'win32gui': win32gui, 'win32con': win32con}), \
                patch.object(win32gui, 'IsWindowVisible', return_value=False), \
                patch.object(win32gui, 'IsIconic', return_value=False), \
                patch.object(win32gui, 'ShowWindow') as show, \
                patch.object(win32gui, 'SetForegroundWindow') as foreground, \
                patch.object(boot, 'pick_window', return_value=win), \
                patch.object(boot, 'tree_state', return_value='ok'), \
                patch.object(boot.subprocess, 'Popen') as popen:
            self.assertTrue(boot.restore_wechat(win))
            show.assert_called_once_with(123, win32con.SW_SHOWNOACTIVATE)
            foreground.assert_not_called()
            popen.assert_not_called()

    def test_ensure_pulses_gate_when_byte_already_one(self):
        # gate 停在 1 但树是空壳：必须走 1 -> 0 -> 1 脉冲，否则 ensure 永远修不回来。
        win = dict(hwnd=123, pid=456, version='4.2.1.11', dll=r'C:\Weixin.dll', base=0x140000000)
        writes = []
        with patch.object(boot, 'pick_window', return_value=win), \
                patch.object(boot, 'tree_state', side_effect=['shell', 'ok']), \
                patch.object(boot, 'restore_wechat', return_value=False), \
                patch.object(boot, '_open_process', return_value=(999, 0)), \
                patch.object(boot, 'candidate_rvas', return_value=[0xb622778]), \
                patch.object(boot, '_read_byte', return_value=1), \
                patch.object(boot, '_write_byte', side_effect=lambda _h, _a, v: writes.append(v) or True), \
                patch.object(boot, '_remember'), \
                patch.object(boot, '_close'):
            res = boot.ensure(settle=0.1)
        self.assertEqual(res['reason'], 'activated')
        self.assertEqual(writes, [0, 1])

    def test_visible_window_with_broken_tree_is_not_popped_again(self):
        win32gui = SimpleNamespace(IsWindowVisible=Mock(), IsIconic=Mock(), ShowWindow=Mock())
        with patch.dict(sys.modules, {'win32gui': win32gui, 'win32con': SimpleNamespace(SW_SHOWNOACTIVATE=4)}), \
                patch.object(win32gui, 'IsWindowVisible', return_value=True), \
                patch.object(win32gui, 'IsIconic', return_value=False), \
                patch.object(win32gui, 'ShowWindow') as show, \
                patch.object(boot.subprocess, 'Popen') as popen:
            self.assertFalse(boot.restore_wechat(dict(hwnd=123, pid=456)))
            show.assert_not_called()
            popen.assert_not_called()


if __name__ == '__main__':
    unittest.main()
