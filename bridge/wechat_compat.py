# -*- coding: utf-8 -*-
"""本机兼容补丁：让桥接在 wechatauto 1.2.10 下仍能拿到微信的 UIA。

背景（2026-11-22 现场实测）：
  1. `WeChatDB._find_weixin_pids()` 用 `tasklist /FI "IMAGENAME eq Weixin.exe"`
     找进程。这台机器上从 Python 子进程执行同样的命令会返回「没有任务匹配」，
     于是桥接启动就报「未检测到 Weixin.exe」并退出。改成先用窗口反查 pid。
  2. 本机微信进程需要 **SeDebugPrivilege** 才能 OpenProcess(VM_READ/WRITE)：
     没有它时 OpenProcess 返回 ERROR_ACCESS_DENIED(5)。而 wechatauto 会 import
     psutil，psutil 的 Windows 扩展在 import 时会把 SeDebugPrivilege 从本进程
     token 里移除（不可再加回）。于是 accessibility gate 的补丁写不进去，
     UIA 树永远不物化 → accountGuard 拦发送。
     对策：**在 import wechatauto 之前**先打开微信进程的句柄缓存起来（此时
     SeDebug 还在），之后把 kernel32.OpenProcess / CloseHandle 包一层：
     命中缓存的 pid 直接返回缓存句柄、CloseHandle 不关它。
  3. `AccessibilityGate._process_modules()` 用 Toolhelp 快照枚举模块，本机对微信
     主进程返回 0 个模块。改用 psapi EnumProcessModulesEx（用上面的缓存句柄）。

补丁幂等，只在内存里替换类方法/函数，不改 vendored 包。
"""

from __future__ import annotations

import sys
import time

_APPLIED = False
_HANDLES = {}          # pid -> 预先打开的进程句柄（带 QUERY|VM_READ|VM_WRITE|VM_OPERATION）

ACCESS = 0x0400 | 0x0010 | 0x0020 | 0x0008   # QUERY_INFORMATION|VM_READ|VM_WRITE|VM_OPERATION


def _log(msg):
    try:
        sys.stderr.write("[compat] %s\n" % msg)
        sys.stderr.flush()
    except Exception:
        pass


def _self_token_info():
    """打印本进程自己的完整性级别/是否提升，确认桥接和微信是否同级。"""
    try:
        import ctypes
        import ctypes.wintypes as wt
        adv = ctypes.windll.advapi32
        k32 = ctypes.windll.kernel32
        k32.GetCurrentProcess.restype = wt.HANDLE
        adv.OpenProcessToken.argtypes = [wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE)]
        adv.GetTokenInformation.argtypes = [wt.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                            wt.DWORD, ctypes.POINTER(wt.DWORD)]
        adv.GetSidSubAuthorityCount.restype = ctypes.POINTER(ctypes.c_ubyte)
        adv.GetSidSubAuthorityCount.argtypes = [ctypes.c_void_p]
        adv.GetSidSubAuthority.restype = ctypes.POINTER(ctypes.c_uint)
        adv.GetSidSubAuthority.argtypes = [ctypes.c_void_p, wt.DWORD]
        tok = wt.HANDLE()
        if not adv.OpenProcessToken(k32.GetCurrentProcess(), 0x0008, ctypes.byref(tok)):
            return "token_fail"
        buf = ctypes.create_string_buffer(128)
        need = wt.DWORD()
        if not adv.GetTokenInformation(tok, 25, buf, 128, ctypes.byref(need)):
            return "il_fail"
        sid = ctypes.cast(buf, ctypes.POINTER(ctypes.c_void_p))[0]
        cnt = adv.GetSidSubAuthorityCount(sid)[0]
        lvl = adv.GetSidSubAuthority(sid, cnt - 1)[0]
        elev = wt.DWORD(0)
        adv.GetTokenInformation(tok, 20, ctypes.byref(elev), 4, ctypes.byref(need))
        return "IL=0x%x elevated=%d" % (lvl, elev.value)
    except Exception as exc:
        return "err:%r" % (exc,)


def enable_debug_privilege():
    """打开 SeDebugPrivilege（管理员 token 里默认是 disabled）。"""
    try:
        import ctypes
        import ctypes.wintypes as wt
        adv = ctypes.WinDLL('advapi32', use_last_error=True)
        k32 = ctypes.WinDLL('kernel32', use_last_error=True)
        adv.OpenProcessToken.argtypes = [wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE)]
        adv.OpenProcessToken.restype = wt.BOOL
        adv.LookupPrivilegeValueW.argtypes = [wt.LPCWSTR, wt.LPCWSTR, ctypes.c_void_p]
        adv.LookupPrivilegeValueW.restype = wt.BOOL
        adv.AdjustTokenPrivileges.argtypes = [wt.HANDLE, wt.BOOL, ctypes.c_void_p,
                                              wt.DWORD, ctypes.c_void_p, ctypes.c_void_p]
        adv.AdjustTokenPrivileges.restype = wt.BOOL
        k32.GetCurrentProcess.restype = wt.HANDLE

        class LUID(ctypes.Structure):
            _fields_ = [('LowPart', wt.DWORD), ('HighPart', wt.LONG)]

        class LAA(ctypes.Structure):
            _fields_ = [('Luid', LUID), ('Attributes', wt.DWORD)]

        class TP(ctypes.Structure):
            _fields_ = [('PrivilegeCount', wt.DWORD), ('Privileges', LAA * 1)]

        token = wt.HANDLE()
        if not adv.OpenProcessToken(k32.GetCurrentProcess(), 0x0020 | 0x0008,
                                    ctypes.byref(token)):
            return False
        luid = LUID()
        if not adv.LookupPrivilegeValueW(None, 'SeDebugPrivilege', ctypes.byref(luid)):
            return False
        tp = TP()
        tp.PrivilegeCount = 1
        tp.Privileges[0].Luid = luid
        tp.Privileges[0].Attributes = 0x0002
        return bool(adv.AdjustTokenPrivileges(token, False, ctypes.byref(tp), 0, None, None))
    except Exception:
        return False


def _pids_from_windows():
    """用微信窗口反查主进程 pid（比 tasklist 可靠）。"""
    try:
        import win32gui
        import win32process
    except Exception:
        return []
    pids = []

    def cb(hwnd, _):
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            cls = win32gui.GetClassName(hwnd) or ''
            text = (win32gui.GetWindowText(hwnd) or '').strip()
            if cls == 'mmui::MainWindow' or (text == '微信' and ('Qt' in cls or 'mmui' in cls)):
                pids.append(win32process.GetWindowThreadProcessId(hwnd)[1])
        except Exception:
            pass
        return True

    try:
        win32gui.EnumWindows(cb, None)
    except Exception:
        return []
    return [p for p in dict.fromkeys(pids) if p]


def _open_handle(pid):
    """用当前（仍带 SeDebug 的）token 打开微信进程。"""
    try:
        import ctypes
        import ctypes.wintypes as wt
        k32 = ctypes.WinDLL('kernel32', use_last_error=True)
        k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        k32.OpenProcess.restype = wt.HANDLE
        h = k32.OpenProcess(ACCESS, False, int(pid))
        return int(h) if h else 0
    except Exception:
        return 0


def _modules_with_handle(handle):
    """psapi 枚举模块，产出 (base, size, name, path)。"""
    import ctypes
    import ctypes.wintypes as wt

    psapi = ctypes.WinDLL('psapi', use_last_error=True)
    psapi.EnumProcessModulesEx.argtypes = [wt.HANDLE, ctypes.c_void_p, wt.DWORD,
                                           ctypes.POINTER(wt.DWORD), wt.DWORD]
    psapi.EnumProcessModulesEx.restype = wt.BOOL
    psapi.GetModuleFileNameExW.argtypes = [wt.HANDLE, wt.HMODULE, wt.LPWSTR, wt.DWORD]
    psapi.GetModuleFileNameExW.restype = wt.DWORD
    psapi.GetModuleInformation.argtypes = [wt.HANDLE, wt.HMODULE, ctypes.c_void_p, wt.DWORD]
    psapi.GetModuleInformation.restype = wt.BOOL

    class MODULEINFO(ctypes.Structure):
        _fields_ = [('lpBaseOfDll', ctypes.c_void_p),
                    ('SizeOfImage', wt.DWORD),
                    ('EntryPoint', ctypes.c_void_p)]

    arr = (wt.HMODULE * 2048)()
    needed = wt.DWORD()
    if not psapi.EnumProcessModulesEx(wt.HANDLE(handle), ctypes.byref(arr),
                                      ctypes.sizeof(arr), ctypes.byref(needed), 3):
        return
    count = needed.value // ctypes.sizeof(wt.HMODULE)
    for i in range(min(count, 2048)):
        buf = ctypes.create_unicode_buffer(1024)
        if not psapi.GetModuleFileNameExW(wt.HANDLE(handle), arr[i], buf, 1024):
            continue
        info = MODULEINFO()
        if not psapi.GetModuleInformation(wt.HANDLE(handle), arr[i], ctypes.byref(info),
                                          ctypes.sizeof(info)):
            continue
        path = buf.value or ''
        name = path.rsplit('\\', 1)[-1]
        yield int(info.lpBaseOfDll or 0), int(info.SizeOfImage or 0), name, path


def _modules_psapi(pid):
    handle = _HANDLES.get(int(pid))
    if not handle:
        handle = _open_handle(pid)
        if handle:
            _HANDLES[int(pid)] = handle
    if not handle:
        return
    yield from _modules_with_handle(handle)


def _install_handle_hooks():
    """让 wechatauto 内部的 OpenProcess 命中缓存句柄不重新打开。"""
    import ctypes
    k32 = ctypes.windll.kernel32
    if getattr(k32, '_whale_compat_hooked', False):
        return
    orig_open = k32.OpenProcess
    orig_close = k32.CloseHandle

    def _open(access, inherit, pid):
        cached = _HANDLES.get(int(pid))
        if cached:
            return cached
        return orig_open(access, inherit, pid)

    def _close(handle):
        try:
            if int(handle) in set(_HANDLES.values()):
                return 1          # 缓存句柄不能关，后面还要用
        except Exception:
            pass
        return orig_close(handle)

    _open.argtypes = orig_open.argtypes
    _open.restype = orig_open.restype
    k32.OpenProcess = _open
    k32.CloseHandle = _close
    k32._whale_compat_hooked = True

    # uia_boot 用的是 ctypes.WinDLL("kernel32", use_last_error=True)（另一个实例），
    # 上面的 windll 补丁管不到它，一并包一层。
    if not getattr(ctypes, "_whale_windll_hooked", False):
        _orig_windll = ctypes.WinDLL

        class _DllProxy(object):
            def __init__(self, dll):
                object.__setattr__(self, "_dll", dll)

            def __getattr__(self, name):
                attr = getattr(self._dll, name)
                if name == "OpenProcess":
                    def _open2(access, inherit, pid):
                        cached = _HANDLES.get(int(pid))
                        if cached:
                            return cached
                        return attr(access, inherit, pid)
                    _open2.argtypes = getattr(attr, "argtypes", None)
                    _open2.restype = getattr(attr, "restype", None)
                    return _open2
                if name == "CloseHandle":
                    def _close2(handle):
                        try:
                            if int(handle) in set(_HANDLES.values()):
                                return 1
                        except Exception:
                            pass
                        return attr(handle)
                    _close2.argtypes = getattr(attr, "argtypes", None)
                    _close2.restype = getattr(attr, "restype", None)
                    return _close2
                return attr

        def _windll(name, *a, **kw):
            return _DllProxy(_orig_windll(name, *a, **kw))

        ctypes.WinDLL = _windll
        ctypes._whale_windll_hooked = True


UIA_GATE_DISABLED = False


def _gate_disabled_by_config():
    """config.json 的 wechat.uiaGate=false 时禁用 UIA gate 热补丁。

    本机实测：往 Weixin.dll 写 gate 字节不会让 mmui 树物化，反而会触发微信
    「为了你的账号安全，请重新登录」的风控强制下线。禁用后只走 OCR/后台发送。
    """
    try:
        import json
        import os
        path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                            'config.json')
        with open(path, encoding='utf-8') as f:
            cfg = json.load(f)
        return cfg.get('wechat', {}).get('uiaGate', True) is False
    except Exception:
        return False


def _install_mmui_present_tolerance(AccessibilityGate):
    """验证放宽：除了给指定 hwnd 找 mmui 子控件，也认桌面上独立的 mmui 顶层窗口。

    现场（12-06 重登录后）：gate 字节写进去、桌面上确实出现了 mmui::MainWindow，
    但 wechatauto 只查传入 hwnd 的子控件，判定失败 → 把字节回滚成 0，
    于是桥接永远起不来。这里把「桌面已有 mmui 主窗」也算成功，避免误回滚。
    """
    raw = AccessibilityGate.__dict__.get('_mmui_present')
    orig = getattr(raw, '__func__', raw)
    if not callable(orig):
        return

    def present(hwnd, timeout=1.0):
        try:
            if orig(hwnd, timeout=timeout):
                return True
        except Exception:
            pass
        try:
            import uiautomation as auto
            for ch in auto.GetRootControl().GetChildren():
                cls = ch.ClassName or ''
                name = ch.Name or ''
                if cls.startswith('mmui::') and (not name or '微信' in name or 'Weixin' in name):
                    return True
        except Exception:
            pass
        return False

    AccessibilityGate._mmui_present = staticmethod(present)
    _log("mmui 验证已放宽（桌面出现 mmui 顶层窗口也算物化）")


def _install_gate_once_guard(AccessibilityGate):
    """树已经在就不写；不在才允许写，同一窗口最多连续失败 3 次。

    背景：每写一次 gate 字节都是一次「改微信进程内存」，微信的异常检测会累积。
    但微信重新登录/重建窗口会把 gate 字节归零（日志：
    "UIA 子控件不可见（gate byte 可能已归零）"），这时必须允许再写一次。
    所以判据是「控件树在不在」，而不是「本进程写过没有」。
    """
    raw = AccessibilityGate.__dict__.get('_hot_activate_accessibility')
    orig = getattr(raw, '__func__', raw)
    if not callable(orig):
        return
    state = {'hwnd': None, 'fails': 0}

    def _tree_present(hwnd):
        try:
            return bool(AccessibilityGate._mmui_present(hwnd, timeout=0.3))
        except Exception:
            return False

    def guarded(cls, hwnd, verify=True, max_candidates=4):
        key = int(hwnd)
        if state['hwnd'] != key:
            state.update(hwnd=key, fails=0)
        if _tree_present(hwnd):
            return True
        if state['fails'] >= 3:
            now = time.time()
            if now - state.get('last_fail', 0) < 600:
                return False
            state['fails'] = 0  # 冷却 10 分钟后允许再试，避免重登录后永久放弃
        try:
            result = orig(cls, hwnd, verify=verify, max_candidates=max_candidates)
        except TypeError:
            result = orig(hwnd, verify=verify, max_candidates=max_candidates)
        if result:
            state['fails'] = 0
            _log("gate 已物化（hwnd=%s），不重复写内存" % key)
        else:
            state['fails'] += 1
            state['last_fail'] = time.time()
            if state['fails'] >= 3:
                _log("gate 连续 %d 次未物化（hwnd=%s），停止重试，避免触发风控"
                     % (state['fails'], key))
        return bool(result)

    AccessibilityGate._hot_activate_accessibility = classmethod(guarded)
    _log("gate 保护已安装（树在就不写；每窗口最多连续失败 3 次）")


def apply():
    """打补丁；成功返回 True。幂等。"""
    global _APPLIED, UIA_GATE_DISABLED
    if _APPLIED:
        return True

    # 第一步：趁 SeDebug 还在，先把微信进程句柄拿住（psutil 之后会移除特权）
    enabled = enable_debug_privilege()
    pids = _pids_from_windows()
    for pid in pids:
        h = _open_handle(pid)
        if h:
            _HANDLES[int(pid)] = h
    il = _self_token_info()
    _log("SeDebug=%s 微信窗口 pid=%s 预打开句柄=%s 本进程 %s"
         % (enabled, pids, len(_HANDLES), il))
    if "IL=0x3000" not in il:
        _log("警告：桥接完整性低于微信（High），窗口操作/内存访问会被 UIPI 拒绝，"
             "UIA 树不会物化。修复：icacls <python.exe> /setintegritylevel High，"
             "WhaleLauncher.exe 同理；仓库目录用 (OI)(CI)High 继承。")

    try:
        from wechatauto import db as wxdb
        from wechatauto.accessibility import AccessibilityGate
    except Exception as exc:
        _log("import wechatauto 失败: %r" % (exc,))
        return False

    # 第二步：进程发现 —— 先窗口反查，再回退 tasklist
    try:
        orig_pids = wxdb.WeChatDB._find_weixin_pids

        def _find_weixin_pids(self):
            got = _pids_from_windows()
            if got:
                return got
            try:
                return orig_pids(self)
            except Exception:
                return []

        wxdb.WeChatDB._find_weixin_pids = _find_weixin_pids
    except Exception:
        pass

    # 第三步：模块枚举 —— psapi + 缓存句柄，失败回退原实现
    try:
        raw = AccessibilityGate.__dict__.get('_process_modules')
        orig_mods = getattr(raw, '__func__', raw)

        def _process_modules(pid):
            try:
                got = list(_modules_psapi(pid))
            except Exception:
                got = []
            if got:
                return iter(got)
            if callable(orig_mods):
                return orig_mods(pid)
            return iter(())

        AccessibilityGate._process_modules = staticmethod(_process_modules)
    except Exception:
        pass

    # 第四步：按 config 禁用注入微信内存的 gate 热补丁（防止风控强制下线）
    if _gate_disabled_by_config():
        UIA_GATE_DISABLED = True
        try:
            import os
            os.environ['WHALE_UIA_GATE'] = '0'
        except Exception:
            pass
        try:
            AccessibilityGate._hot_activate_accessibility = classmethod(
                lambda cls, hwnd, verify=True, max_candidates=4: False)
        except Exception:
            pass
        _log("config wechat.uiaGate=false：已禁用 UIA gate 热补丁（不再写微信进程内存）")
    else:
        # 同一个微信进程最多热激活 3 次：成功一次后不再重复写内存，
        # 失败也不再无限重试。微信重启（pid 变化）后自动重新计数。
        try:
            _install_gate_once_guard(AccessibilityGate)
            _install_mmui_present_tolerance(AccessibilityGate)
        except Exception as exc:
            _log("gate 一次性保护安装失败: %r" % (exc,))

    # 第五步：让 wechatauto 内部的 OpenProcess/CloseHandle 用上缓存句柄
    try:
        _install_handle_hooks()
    except Exception as exc:
        _log("hook OpenProcess 失败: %r" % (exc,))

    _APPLIED = True
    _log("compat 已应用，缓存句柄=%d" % len(_HANDLES))
    return True
