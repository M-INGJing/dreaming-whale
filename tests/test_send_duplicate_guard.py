# -*- coding: utf-8 -*-
"""发送防重（bridge/sender_mixin.py）：回车/点击已发生后，结果不确定就按“已发出/未确认”处理。

2026-12-15 09:00 的线上事故：UIA 树没物化 → 走键盘通道；键盘通道其实把第一条发出去了，
但当时数据库 WAL 合并失败、回读确认不到 → 旧代码返回 False → send_text 继续兜底，
第二轮又调了一次键盘通道 → 同一条主动搭话发了两遍。

本文件是 AST 级结构回归：任何通道一旦“回車已按/发送已操作”，必须走 'unconfirmed'
并让调用方停止重试/换通道；只有发送前失败才允许继续往下试。
"""
import ast
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tests'))

from bridge_ast import _TREES  # noqa: E402


def _function(name):
    for _path, tree in _TREES:
        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef) and node.name == name:
                return node
    raise AssertionError('bridge/*.py 里找不到函数 %s' % name)


def _constants(node):
    out = []
    for n in ast.walk(node):
        if isinstance(n, ast.Constant) and isinstance(n.value, str):
            out.append(n.value)
    return out


def _names(node):
    out = set()
    for n in ast.walk(node):
        if isinstance(n, ast.Attribute):
            out.add(n.attr)
        elif isinstance(n, ast.Name):
            out.add(n.id)
    return out


class SendOnceGuard(unittest.TestCase):
    def test_keyboard_send_returns_unconfirmed_after_enter(self):
        fn = _function('keyboard_send')
        names = _names(fn)
        self.assertIn('enter_pressed', names, '要记“回车按没按”')
        consts = _constants(fn)
        self.assertGreaterEqual(consts.count('unconfirmed'), 2,
                                '键盘通道：DB 没确认 & 异常路径都可能是回車已按 → unconfirmed')
        src = ast.get_source_segment((ROOT / 'bridge' / 'sender_mixin.py').read_text(encoding='utf-8'), fn)
        self.assertRegex(src, r'tap\(win32con\.VK_RETURN\)\s*\n\s*enter_pressed = True',
                         '发送回车后要把 enter_pressed 置 True')
        self.assertLess(src.index('enter_pressed = True'), src.index('want = str(text).strip()'),
                        '标记要在回读确认之前')
        self.assertIn("return 'unconfirmed' if enter_pressed else False", src,
                      '异常路径：回车按过 → unconfirmed；没按过 → False')

    def test_send_text_stops_on_unconfirmed(self):
        fn = _function('send_text')
        consts = _constants(fn)
        self.assertGreaterEqual(consts.count('unconfirmed'), 4,
                                'send_text 要识别键盘/UIA/重试/后续键盘四处 unconfirmed')
        self.assertIn('已尝试发送', consts, 'OCR 兜底要把 wechatauto 的“已尝试发送”当未确认')
        src = ast.get_source_segment((ROOT / 'bridge' / 'sender_mixin.py').read_text(encoding='utf-8'), fn)
        for mark in ["_kres == 'unconfirmed'", "_ures == 'unconfirmed'", "_ures2 == 'unconfirmed'", "_kres2 == 'unconfirmed'", "'已尝试发送' in _rmsg"]:
            i = src.find(mark)
            self.assertGreaterEqual(i, 0, '缺少分支：' + mark)
            tail = src[i:i + 700]
            self.assertIn('return True', tail, mark + ' 命中后要立刻按已发出返回，不能再换通道重发')

    def test_uia_send_uses_send_attempted(self):
        fn = _function('uia_send')
        consts = _constants(fn)
        self.assertIn('_send_attempted', consts,
                      'UIA 要认 wechatauto 的 _send_attempted：回车已投递就不能再重试')
        self.assertGreaterEqual(consts.count('unconfirmed'), 2)


if __name__ == '__main__':
    unittest.main()
