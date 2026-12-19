# -*- coding: utf-8 -*-
"""微信登录助手：把「点『我知道了』→ 点『进入微信』→ 等手机确认」固化下来。

背景：微信被风控强制重新登录后，登录窗会盖一个「提示 / 我知道了」弹窗，
需要先关掉再点「进入微信」，最后在手机上确认。之前每次都要人工点。

用法：
    python bridge/login_assist.py            # 点一次，然后等主窗出现（最多 180 秒）
    python bridge/login_assist.py --once     # 只点，不等
    python bridge/login_assist.py --dry-run  # 只报告窗口状态，不点击

实现：
  * 优先用 UIA 找按钮（登录窗是 mmui 控件，能找到「我知道了」「进入微信」）；
  * 找到按钮后按它的屏幕矩形中心做真实鼠标点击（UIA Invoke 对这个弹窗无效）；
  * UIA 拿不到控件时回退到窗口相对坐标（见 ACK_RATIO / ENTER_RATIO）；
  * 已经在主窗（宽 >= 700px）就直接返回，不会乱点；
  * 点击发不出去（SetCursorPos 被拒绝）时报失败，不假装点过。

只点按钮，不碰微信进程内存。

**只做人工工具（2026-12-19 用户要求）**：不会由桥接/看门狗自动调用；
只有用户明确要求时才运行，不要把它接回自动流程。
"""

from __future__ import annotations

import argparse
import os
import sys
import time

LOGIN_WINDOW_MAX_WIDTH = 500     # 登录窗约 296~330 宽；主窗 864
MAIN_WINDOW_MIN_WIDTH = 700

# 登录窗 296x388 按 100% DPI 实测（微信 4.x，「为了你的账号安全，请重新登录」那次）：
# 提示框「我知道了」中心 y≈247、登录页「进入微信」中心 y≈314，按窗口高度归一是
# 0.585 / 0.758。旧值 0.66 / 0.78 分别落在提示框的留白和按钮下沿，等于空点——
# 2026-12 那次「点了没反应」就是这两个数没跟着登录窗布局更新。
ACK_RATIO = 0.585
ENTER_RATIO = 0.758

TITLES = ('微信', 'Weixin')


def _log(msg):
    line = '[%s] %s' % (time.strftime('%Y-%m-%d %H:%M:%S'), msg)
    try:
        print(line, flush=True)
    except Exception:
        pass
    try:
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        path = os.path.join(root, 'data', 'login-assist.log')
        with open(path, 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except Exception:
        pass


def find_windows():
    """返回 [(hwnd, title, rect, width, height)]。"""
    try:
        import win32gui
        import win32process  # noqa: F401
    except Exception:
        return []
    out = []

    def _cb(hwnd, _):
        try:
            title = win32gui.GetWindowText(hwnd) or ''
            if title in TITLES and win32gui.IsWindowVisible(hwnd):
                r = win32gui.GetWindowRect(hwnd)
                out.append((hwnd, title, r, r[2] - r[0], r[3] - r[1]))
        except Exception:
            pass
        return True

    try:
        win32gui.EnumWindows(_cb, None)
    except Exception:
        return []
    return out


def is_logged_in(windows=None):
    windows = find_windows() if windows is None else windows
    return any(w >= MAIN_WINDOW_MIN_WIDTH for _h, _t, _r, w, _h2 in windows)


def _find_control(hwnds, names):
    """在给定窗口的 UIA 树里找名字匹配的控件，返回 (control, rect) 或 (None, None)。"""
    try:
        import uiautomation as auto
    except Exception:
        return None, None
    want = set(names)

    def _walk(ctrl, depth=0):
        if depth > 8:
            return None
        try:
            children = ctrl.GetChildren()
        except Exception:
            return None
        for child in children:
            try:
                if child.Name in want:
                    return child
            except Exception:
                pass
            got = _walk(child, depth + 1)
            if got is not None:
                return got
        return None

    for hwnd in hwnds:
        try:
            root = auto.ControlFromHandle(hwnd)
        except Exception:
            continue
        found = _walk(root)
        if found is not None:
            try:
                return found, found.BoundingRectangle
            except Exception:
                return found, None
    return None, None


def _user32():
    import ctypes
    return ctypes.windll.user32


def _click(x, y):
    """真实鼠标点击。系统拒绝移动光标时返回 False。

    降权运行时（被沙箱降到低完整性级别、或微信比本进程权限高）``SetCursorPos``
    返回 0、光标原地不动，后面的 ``mouse_event`` 也落在原处。以前这里不看返回值，
    日志照样打「已发起登录」，看着像点过其实是空点，掉线自动恢复就这样静默失效。
    """
    user32 = _user32()
    if not user32.SetCursorPos(int(x), int(y)):
        _log('点不了 (%d,%d)：SetCursorPos 被拒绝，进程权限不足（降权沙箱/低完整性级别）' % (x, y))
        return False
    time.sleep(0.25)
    user32.mouse_event(0x0002, 0, 0, 0, 0)   # LEFTDOWN
    time.sleep(0.08)
    user32.mouse_event(0x0004, 0, 0, 0, 0)   # LEFTUP
    time.sleep(0.8)
    return True


def fallback_point(rect, ratio):
    """窗口 rect ((l,t,r,b)) 里「水平居中、高度 ratio」的屏幕坐标。"""
    left, top, right, bottom = rect[0], rect[1], rect[2], rect[3]
    return (left + (right - left) // 2, top + int((bottom - top) * ratio))


def _click_name(hwnds, names, fallback=None):
    """点名字命中的按钮；UIA 不可用时用 fallback(窗口高度比例) 计算坐标。"""
    ctrl, rect = _find_control(hwnds, names)
    if ctrl is not None and rect is not None:
        x = (rect.left + rect.right) // 2
        y = (rect.top + rect.bottom) // 2
        _log('点击 %r（UIA 坐标 %d,%d）' % (ctrl.Name, x, y))
        return _click(x, y)
    if ctrl is not None:
        try:
            ctrl.GetInvokePattern().Invoke()
            _log('Invoke %r（无矩形）' % (ctrl.Name,))
            return True
        except Exception:
            pass
    if fallback is not None:
        windows = find_windows()
        if windows:
            _hwnd, _t, r, _w, _h = max(windows, key=lambda it: it[3] * it[4])
            x, y = fallback_point(r, fallback)
            _log('UIA 没找到 %r，回退坐标 %d,%d' % (names, x, y))
            return _click(x, y)
    _log('没找到按钮 %r，也没法回退' % (names,))
    return False


def assist_once(log=_log):
    """点掉提示框、点「进入微信」。返回 True=已登录/已发出登录请求。"""
    windows = find_windows()
    if not windows:
        log('没找到微信窗口（没登录/被托盘）')
        return False
    if is_logged_in(windows):
        log('微信已经是登录状态（主窗 %dpx）' % max(w for *_x, w, _y in windows))
        return True
    hwnds = [w[0] for w in windows]
    log('当前是登录窗：%s' % [(h, w, h2) for h, _t, _r, w, h2 in windows])

    clicked_ok = _click_name(hwnds, ('我知道了', '知道了'), fallback=ACK_RATIO)
    # 点掉提示框后登录页要重新渲染，'进入微信' 可能 1~4 秒后才出现在 UIA 树里；
    # 固定 sleep(0.5) 太早，会落到 fallback 坐标（按钮还没出来/位置未定）。这里轮询等它出现。
    waited = 0.0
    while waited < 6.0:
        ctrl, rect = _find_control(hwnds, ('进入微信', '登录'))
        if ctrl is not None and rect is not None:
            break
        time.sleep(0.4)
        waited += 0.4
    if waited >= 0.4:
        log('等了 %.1fs 等「进入微信」按钮出现' % waited)
    clicked_enter = _click_name(hwnds, ('进入微信', '登录'), fallback=ENTER_RATIO)
    if clicked_enter:
        log('已发起登录，等待手机确认…')
    elif not clicked_ok:
        log('两次点击都没发出去（光标动不了），检查进程权限后手动点一次')
    return bool(clicked_enter or clicked_ok)


def wait_logged_in(timeout=180, interval=3, log=_log):
    deadline = time.time() + max(5, timeout)
    while time.time() < deadline:
        if is_logged_in():
            log('微信已进入主窗（登录成功）')
            return True
        time.sleep(interval)
    log('等待超时（%ds），可能还没在手机上确认' % timeout)
    return False


def main(argv=None):
    parser = argparse.ArgumentParser(description='微信登录助手')
    parser.add_argument('--once', action='store_true', help='只点按钮，不等主窗')
    parser.add_argument('--dry-run', action='store_true', help='只报告状态，不点击')
    parser.add_argument('--timeout', type=int, default=180, help='等待手机确认的秒数')
    args = parser.parse_args(argv)

    windows = find_windows()
    _log('窗口：%s' % [(h, t, w, h2) for h, t, _r, w, h2 in windows])
    if args.dry_run:
        return 0 if is_logged_in(windows) else 1
    if is_logged_in(windows):
        _log('已经是登录状态，不用处理')
        return 0
    assist_once()
    if args.once:
        return 0
    return 0 if wait_logged_in(args.timeout) else 2


if __name__ == '__main__':
    sys.exit(main())
