# -*- coding: utf-8 -*-
"""断线漏回补回（bridge/catchup.py）的离线测试 + 桥接接线检查。"""
import ast
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'bridge'))

import catchup  # noqa: E402

SELF = 'wxid_self'


def row(lid, ts, sender, content='', shard='message_0.db'):
    return {
        'local_id': lid, 'create_time': ts, 'sender_username': sender,
        'content': content, 'shard': shard,
    }


class CatchupSelectTests(unittest.TestCase):
    def test_picks_unanswered_user_messages_in_window(self):
        rows = [
            row(3, 300, 'wxid_a', '人呢'),
            row(2, 240, 'wxid_a', '下次啥时候'),
            row(1, 230, SELF, '行 不发那个了'),
        ]
        got = catchup.select_missed([('wxid_a', rows)], SELF, cutoff=100, upper=1000)
        self.assertEqual([m['content'] for m in got], ['下次啥时候', '人呢'])
        self.assertTrue(all(m['username'] == 'wxid_a' for m in got))

    def test_excludes_messages_with_self_reply_after(self):
        rows = [
            row(4, 300, 'wxid_a', '在吗'),      # 最后一条自己的消息之后 → 漏回
            row(3, 250, SELF, '回过了'),        # 回复了 200
            row(2, 200, 'wxid_a', '人呢'),
            row(1, 100, SELF, '旧回复'),
        ]
        got = catchup.select_missed([('wxid_a', rows)], SELF, cutoff=50, upper=1000)
        self.assertEqual([m['local_id'] for m in got], [4])

    def test_window_bounds_cutoff_and_upper(self):
        rows = [row(3, 900, 'wxid_a', '太新'), row(2, 500, 'wxid_a', '刚好'), row(1, 100, 'wxid_a', '太旧')]
        got = catchup.select_missed([('wxid_a', rows)], SELF, cutoff=200, upper=500)
        self.assertEqual([m['content'] for m in got], ['刚好'])

    def test_done_marker_and_skip_chats(self):
        chats = [
            ('wxid_a', [row(1, 500, 'wxid_a', '漏回的')]),
            ('wxid_b', [row(2, 500, 'wxid_b', '补过了')]),
            ('filehelper', [row(3, 500, 'filehelper', '系统')]),
            ('gh_123', [row(4, 500, 'gh_123', '公众号')]),
            ('wxid_self', [row(5, 500, SELF, '自己')]),
        ]
        done = ['wxid_b:message_0.db:2']
        got = catchup.select_missed(chats, SELF, cutoff=100, done=done)
        self.assertEqual([(m['username'], m['content']) for m in got], [('wxid_a', '漏回的')])

    def test_sorted_across_chats_and_skips_empty_or_no_sender(self):
        chats = [
            ('wxid_b', [row(9, 700, 'wxid_b', 'b 晚')]),
            ('wxid_a', [row(8, 600, 'wxid_a', 'a 早'), {'local_id': 7, 'create_time': 650, 'content': '无 sender'}]),
            ('wxid_c', []),
        ]
        got = catchup.select_missed(chats, SELF, cutoff=100)
        self.assertEqual([m['content'] for m in got], ['a 早', 'b 晚'])

    def test_merge_done_dedupes_and_caps(self):
        got = catchup.merge_done(['a', 'b', 'a'], ['c', 'b'], cap=3)
        self.assertEqual(got, ['a', 'b', 'c'])
        self.assertEqual(len(catchup.merge_done([], [str(i) for i in range(500)], cap=300)), 300)


class CatchupWiringTests(unittest.TestCase):
    def _read(self, rel):
        with open(os.path.join(ROOT, rel), encoding='utf-8') as f:
            return f.read()

    def test_receiver_has_replay_and_catchup(self):
        src = self._read('bridge/receiver_mixin.py')
        tree = ast.parse(src)
        methods = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef):
                methods.setdefault(node.name, []).append(node)
        self.assertIn('catch_up_missed', methods)
        self.assertIn('catchup_loop', methods)
        on_message = methods['on_message'][0]
        args = [a.arg for a in on_message.args.args]
        self.assertIn('replay', args, 'on_message 应支持 replay=True 绕过过期检查')
        self.assertIn('self.on_message(m, None, replay=True)', src)
        self.assertIn('bridge-catchup.json', src)
        self.assertIn('补回断线期间漏回消息', src)

    def test_app_starts_catchup_loop_and_engine_reads_config(self):
        app = self._read('bridge/app.py')
        self.assertIn("target=self.catchup_loop", app)
        engine = self._read('bridge/engine.py')
        self.assertIn('CATCHUP_SEC', engine)
        self.assertIn("catchUpSec", engine)

    def test_login_watch_never_auto_clicks_and_manual_tool_is_kept(self):
        # 用户要求：不要自动登录微信，只允许明确要求时再登录
        watch = self._read('bridge/login_watch.py')
        for bad in ('assist_once', '_maybe_assist', '_run_assist', 'import login_assist', 'loginAssist'):
            self.assertNotIn(bad, watch, '看门狗不能自动登录: ' + bad)
        self.assertIn('不会自动登录', watch)
        # 人工工具还在，但只能手动运行
        assist = self._read('bridge/login_assist.py')
        self.assertIn('def assist_once', assist)
        self.assertIn('只做人工工具', assist)
        self.assertIn("_find_control(hwnds, ('进入微信', '登录'))", assist)

    def test_login_assist_config_removed_everywhere(self):
        for rel in ('config.example.json', 'src/infra/config.js', 'src/infra/configSchema.js'):
            self.assertNotIn('loginAssist', self._read(rel), rel + ' 不应再暴露自动登录开关')
        self.assertIn('catchUpSec', self._read('config.example.json'))
        self.assertIn('catchUpSec', self._read('src/infra/config.js'))
        self.assertIn('catchUpSec', self._read('src/infra/configSchema.js'))


if __name__ == '__main__':
    unittest.main()
