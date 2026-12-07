# -*- coding: utf-8 -*-
"""表情包 webp 转码：webp 粘贴会被微信当文件卡片发，发送前要转 png/gif。"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'bridge'))

from PIL import Image  # noqa: E402

import sticker_transport  # noqa: E402


class NormalizeStickerImageTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='whale-sticker-webp-')

    def test_webp_converted_to_png(self):
        src = os.path.join(self.dir, 'a.webp')
        Image.new('RGB', (8, 8), (10, 20, 30)).save(src, 'WEBP')
        out = sticker_transport.normalize_sticker_image(src)
        self.assertTrue(out.endswith('.png'))
        self.assertTrue(os.path.exists(out))
        with Image.open(out) as im:
            self.assertEqual(im.format, 'PNG')
            self.assertEqual(im.size, (8, 8))

    def test_non_webp_untouched(self):
        src = os.path.join(self.dir, 'b.png')
        Image.new('RGB', (4, 4), (1, 2, 3)).save(src, 'PNG')
        self.assertEqual(sticker_transport.normalize_sticker_image(src), src)

    def test_broken_webp_returns_original(self):
        src = os.path.join(self.dir, 'c.webp')
        with open(src, 'wb') as f:
            f.write(b'not a webp')
        self.assertEqual(sticker_transport.normalize_sticker_image(src), src)


if __name__ == '__main__':
    unittest.main()
