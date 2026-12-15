# -*- coding: utf-8 -*-
"""Bridge runtime mixin: SenderMixin."""
import engine as G


class SenderMixin:

    def bg_send(self, text, chat_display_name, chat_username=''):
        """零焦点通道：用窗口消息打字 + 点发送，全程不抢前台。

        见 `bridge/bg_sender.py` 与 `docs/微信消息后台发送.md`。失败返回 False，
        由 send_text 继续走 UIA / 键盘 / OCR。**不动 gui、不碰 win32gui**，
        所以即使 wechatauto 的 UIA 引擎挂了这条也能用。
        """
        if not G.BG_SEND.get('enabled', True) or self.BG_STATS['disabled']:
            return False
        if G.time.time() < self.BG_STATS['cooldownUntil']:
            return False
        try:
            import bg_sender
        except Exception:
            try:
                from . import bg_sender
            except Exception as e:
                self.BG_STATS['disabled'] = True
                G.log('后台通道：模块导入失败，本次运行内关闭这条通道：', repr(e))
                return False
        hwnd = self._bg_hwnd()
        if not hwnd:
            return False
        try:
            bg_sender.configure(G.BG_SEND, state_file=G.os.path.join(G.ROOT, 'data', 'wechat-encoding.json'))
        except Exception:
            pass
        if chat_username:
            keys = self.aliases_for(chat_username, chat_display_name) or [chat_display_name]
        else:
            keys = [chat_display_name]
        t0 = G.time.time()
        try:
            ok, why = bg_sender.send(text, chat=keys, hwnd=hwnd, log=G.log, char_gap=G.BG_SEND.get('charGap', 0.04), strip_unencodable=G.BG_SEND.get('strip', True), verify=G.BG_SEND.get('verify', True), unhide=G.BG_SEND.get('unhide', True), char_mode=G.BG_SEND.get('charMode') or 'auto')
        except Exception as e:
            ok, why = (False, 'exception:' + type(e).__name__)
            G.log_warn('后台通道异常：', repr(e))
        self.BG_STATS['tried'] += 1
        self.BG_STATS['last'] = why
        self.BG_STATS['lastAt'] = G.time.time()
        if why == 'chat_mismatch':
            raise G.ChatIdentityError('后台通道：当前会话不是目标 %r' % chat_display_name)
        if why == 'content_mismatch':
            raise G.DraftDirtyError('正文回读校验未通过，本次输入已清理，未发送（%s）' % why)
        if why in ('input_dirty', 'residue_left', 'input_not_empty'):
            raise G.DraftDirtyError('输入框存在草稿或正文校验失败，请检查草稿后再试（%s）' % why)
        if ok:
            self.BG_STATS['ok'] += 1
            self.BG_STATS['treeFails'] = 0
            G.log('后台通道发送成功（%s，%.1fs）' % (why, G.time.time() - t0))
            return True
        G.log('后台通道没发出去（%s，%.1fs），换下一条通道：%s' % (why, G.time.time() - t0, chat_display_name))
        if why == 'tree_not_ready':
            self.BG_STATS['treeFails'] += 1
            if self.BG_STATS['treeFails'] >= 3:
                self.BG_STATS['cooldownUntil'] = G.time.time() + 600
                self.BG_STATS['treeFails'] = 0
                G.log_throttled('bg-tree-cooldown', '后台通道连续 3 次读不到控件树，先停 10 分钟再试（其余通道不受影响）。排查：python -m bridge --bg-probe')
        if why == 'uipi_denied':
            G.log_throttled('bg-uipi', '后台通道被 UIPI 拒绝：微信是管理员权限、桥接不是。把两边权限调成一样（都用管理员，或都不用）即可。')
        elif why == 'minimized':
            G.log_throttled('bg-min', '微信最小化了：零焦点通道要求窗口显示出来（用「显示但不激活」拉出来，不抢前台）。')
        elif why == 'tree_not_ready':
            G.log_throttled('bg-tree', '后台通道读不到控件树：确认微信没缩在托盘；4.2 需要 wechatauto 的 gate 热激活，必要时提权重试。诊断：python -m bridge --bg-probe')
        elif why == 'chat_not_found' and chat_username:
            G.log('后台通道：%s 不在会话列表里，改用会搜索的通道' % chat_display_name)
        return False

    def uia_send(self, text, who, username=''):
        """优先用 UIA 发送：不依赖 OCR 找发送按钮，成功后返回 True。"""
        if not self.account_send_allowed('UIA'):
            return False
        if not self.wechat_window_alive():
            with self.gui_lock:
                self.UIA_CACHE['u'] = None
            return False
        u = self.UIA_CACHE['u']
        try:
            with self.gui_lock:
                fresh = self.gui._get_uia() if self.gui is not None else None
            if fresh is not None:
                u = fresh
            self.UIA_CACHE['u'] = u
        except Exception:
            u = self.UIA_CACHE['u']
        if u is None:
            return False
        if G.BACKGROUND_SEND:
            self.install_quiet_uia(u)
        keys = self.aliases_for(username, who) if username else [who]
        try:
            cur = None
            try:
                cur = u.current_chat()
            except Exception:
                pass
            # 微信 4.2 在发送/切换会话之后会短暂把标题读成空。旧代码只看一次就当
            # 「不在目标会话」，于是又去点会话行；点一下之后标题更久读不到，还会
            # 退到搜索框兜底（现场：10 秒卡在 open_chat）。先等它自己刷新。
            for _ in range(5):
                if cur:
                    break
                G.time.sleep(0.2)
                try:
                    cur = u.current_chat()
                except Exception:
                    cur = None
            # 判定和文字发送的 [核对] 一样：完全相同，或「成员甲、成员乙」集合吻合。
            hit_cur = False
            if cur:
                try:
                    hit_cur = G._chat_identity_level(cur, keys) is not None or cur == who
                except Exception:
                    hit_cur = cur == who or any((cur == k for k in keys if k))
            if not hit_cur and username:
                hit_cur = bool(cur) and self.open_cache.get(username) == cur
            if not hit_cur:
                if not u.open_chat(keys):
                    try:
                        u.back_to_chat_tab()
                    except Exception:
                        pass
                    if not u.open_chat(keys):
                        return False
                if username:
                    try:
                        self.open_cache[username] = u.current_chat() or ''
                        G.log('UIA 已切到会话：', self.open_cache[username])
                    except Exception:
                        pass
            self._require_chat_identity(u, who, keys, 'UIA')
            t_open = G.time.time()
            sent_ok = False
            try:
                sent_ok = bool(u.send_text(text))
            except G.ChatIdentityError:
                raise
            except Exception:
                sent_ok = False
            # wechatauto 的 send_text 在按回车前会把 _send_attempted 置 True：
            # 回车可能已经投递，只是回读/后续步骤失败。这时不能再重试或换通道，否则会发两遍。
            if not sent_ok and getattr(u, '_send_attempted', False):
                G.log_warn('UIA 已投递回车但结果未确认；按已发出处理，不再重试/换通道，避免重复 → %s' % who)
                return 'unconfirmed'
            if not sent_ok:
                try:
                    u.back_to_chat_tab()
                    if not u.open_chat(keys):
                        sent_ok = False
                    else:
                        self._require_chat_identity(u, who, keys, 'UIA 重试')
                        sent_ok = bool(u.send_text(text))
                except G.ChatIdentityError:
                    raise
                except Exception:
                    sent_ok = False
                if not sent_ok and getattr(u, '_send_attempted', False):
                    G.log_warn('UIA 重试已投递回车但结果未确认；按已发出处理，不再换通道，避免重复 → %s' % who)
                    return 'unconfirmed'
            G.log('UIA 发送耗时 %.1fs（打开会话+输入）' % (G.time.time() - t_open))
            if sent_ok:
                try:
                    leftover = self._input_value(u).strip()
                except Exception:
                    leftover = ''
                if leftover:
                    G.log('UIA 报发送成功但输入框还有 %d 字，补按一次回车' % len(leftover))
                    self.press_enter(False)
                return True
        except G.ChatIdentityError:
            raise
        except Exception as e:
            G.log_warn('UIA 发送异常：', repr(e))
        return False

    def recover_uia(self, reason=''):
        """强制重新热激活 UIA（rewrite gate byte + 校验），成功返回 True。

        微信跑久了会把 accessibility gate byte 归零，UIA 引擎就变成「假死」：
        能读消息、发不出去。以前只能重启桥接；这里让它自己救回来。
        """
        try:
            if self.gui is None:
                return False
            if not self.wechat_window_alive():
                with self.gui_lock:
                    self.UIA_CACHE['u'] = None
                G.log('UIA 重新热激活跳过（微信主窗当前不存在）')
                return False
            with self.gui_lock:
                u = self.gui._get_uia(refresh=True)
            self.UIA_CACHE['u'] = u
            if u is not None:
                G.log('UIA 已重新热激活%s' % ('（' + reason + '）' if reason else ''))
                return True
            G.log_warn('UIA 重新热激活失败%s' % ('（' + reason + '）' if reason else ''))
        except Exception as e:
            G.log('UIA 重新热激活异常：', repr(e))
        return False

    def keyboard_send(self, text, chat_display_name, chat_username=''):
        """完全不依赖 UIA 的发送通道：Ctrl+F 搜索会话 → 粘贴 → 回车 → 回读数据库确认。

        为什么需要它：UIA 依赖微信的 accessibility gate，微信跑久了/窗口状态怪的时候
        整条路都会挂（见 recover_uia 的注释）。键盘通道只用 Win32 按键 + 剪贴板，
        走的是微信自己的搜索框，不碰 accessibility。
        代价：会抢前台、慢一些，所以只在 UIA 真的发不出去时用。
        """
        if not self.account_send_allowed('键盘通道'):
            return False
        try:
            import ctypes
            import win32api
            import win32clipboard
            import win32con
            import win32gui
            user32 = ctypes.windll.user32
        except Exception as e:
            G.log('键盘通道不可用（缺少 win32 模块）：', repr(e))
            return False
        hwnd = int(self.ACCOUNT.get('hwnd') or 0) or self.find_weixin_hwnd()
        if not hwnd:
            G.log('键盘通道：找不到微信主窗')
            return False

        def fg():
            return user32.GetForegroundWindow()
        if fg() != hwnd:
            user32.keybd_event(win32con.VK_MENU, 0, 0, 0)
            G.time.sleep(0.05)
            user32.SetForegroundWindow(hwnd)
            G.time.sleep(0.2)
            user32.keybd_event(win32con.VK_MENU, 0, 2, 0)
            G.time.sleep(0.2)
        if fg() != hwnd:
            try:
                user32.SwitchToThisWindow(hwnd, True)
                G.time.sleep(0.3)
            except Exception:
                pass
        if fg() != hwnd:
            # 后台进程直接 SetForegroundWindow 常被系统拒绝；挂到前台线程再抢
            try:
                import win32api as _wa
                fg_hwnd = fg()
                tid_fg = user32.GetWindowThreadProcessId(fg_hwnd, None) if fg_hwnd else 0
                tid_me = _wa.GetCurrentThreadId()
                attached = bool(tid_fg) and bool(user32.AttachThreadInput(tid_me, tid_fg, True))
                try:
                    user32.BringWindowToTop(hwnd)
                    user32.SetForegroundWindow(hwnd)
                    G.time.sleep(0.3)
                finally:
                    if attached:
                        user32.AttachThreadInput(tid_me, tid_fg, False)
            except Exception:
                pass
        if fg() != hwnd:
            G.log('键盘通道：抢不到前台，放弃这次（UIA 也不可用时这条就发不出去了）')
            return False

        def set_clip(t):
            opened = False
            for _ in range(5):
                try:
                    win32clipboard.OpenClipboard()
                    opened = True
                    break
                except Exception:
                    G.time.sleep(0.1)
            if not opened:
                raise RuntimeError('剪贴板打不开（可能被别的程序占用）')
            try:
                win32clipboard.EmptyClipboard()
                win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, t)
            finally:
                win32clipboard.CloseClipboard()

        def get_clip():
            """读出剪贴板当前文本；没有文本/读不到返回 None（M6 还原用）。"""
            for _ in range(5):
                try:
                    win32clipboard.OpenClipboard()
                    try:
                        return win32clipboard.GetClipboardData(win32clipboard.CF_UNICODETEXT)
                    finally:
                        win32clipboard.CloseClipboard()
                except Exception:
                    G.time.sleep(0.1)
            return None

        def restore_clip(saved):
            """发完把用户剪贴板还回去（M6）：以前发完剪贴板里一直留着要发的内容。"""
            if saved is None:
                return
            try:
                set_clip(saved)
            except Exception as e:
                G.log('键盘通道：还原剪贴板失败：', repr(e))

        def tap(vk, mods=()):
            for m in mods:
                user32.keybd_event(m, 0, 0, 0)
            user32.keybd_event(vk, 0, 0, 0)
            user32.keybd_event(vk, 0, 2, 0)
            for m in reversed(mods):
                user32.keybd_event(m, 0, 2, 0)
            G.time.sleep(0.12)

        def confirmed_target():
            """打开会话后确认「现在开着的到底是谁」。

            键盘通道是模拟按键，搜不到人时回车会落到「当前那个会话」上，
            正文就直接发给别人了 —— 2026-10-25 12:21 的日志里就出现过
            「键盘通道：按键发了，但数据库里没确认到（可能发到了别的会话）」。
            这里用 UIA 的只读能力核对（读会话名在「能读不能发」的假死状态下依然可用）；
            读不到就宁可这条失败，也不盲发 —— 私聊内容发错人比晚回一条严重得多。
            返回 (是否匹配, 当前会话名)。
            """
            try:
                u = self.gui._get_uia() if self.gui is not None else None
                cur = u.current_chat() if u is not None else None
            except Exception:
                cur = None
            if not cur:
                return (None, None)
            cands = {chat_display_name}
            try:
                if chat_username:
                    cands.update(self.aliases_for(chat_username, chat_display_name))
                    cached = self.open_cache.get(chat_username)
                    if cached:
                        cands.add(cached)
            except Exception:
                pass
            # 和 [核对] 同一套判定：未命名群的标题是成员名拼起来的，DB 顺序可能不同，
            # 只按字符串相等会把这句判成「发到了别的会话」。
            try:
                return (G._chat_identity_level(cur, cands) is not None, cur)
            except Exception:
                return (cur in cands, cur)
        t_start = G.time.time()
        enter_pressed = False
        saved_clip = get_clip()
        try:
            tap(ord('F'), (win32con.VK_CONTROL,))
            G.time.sleep(0.5)
            set_clip(chat_display_name)
            tap(ord('V'), (win32con.VK_CONTROL,))
            G.time.sleep(0.8)
            tap(win32con.VK_RETURN)
            G.time.sleep(0.9)
            matched, cur = confirmed_target()
            if matched is None:
                uia_missing = True
                try:
                    uia_missing = self.gui is None or self.gui._get_uia() is None
                except Exception:
                    uia_missing = True
                if not uia_missing:
                    G.log('键盘通道：读不到当前会话名，为防发错人这次不发')
                    raise G.ChatIdentityError('键盘通道读不到当前会话名')
                # UIA 树拿不到（gate 被微信重置）时没法核对会话名；
                # 继续发送，用数据库回读确认是不是发到了目标会话。
                G.log('键盘通道：UIA 不可用，跳过会话名核对；发送后用数据库确认')
                matched = True
            if not matched:
                G.log('键盘通道：打开的是「%s」而不是「%s」，为防发错人这次不发' % (cur or '', chat_display_name))
                raise G.ChatIdentityError('键盘通道打开的是 %r 而不是 %r' % (cur, chat_display_name))
            set_clip(text)
            tap(ord('V'), (win32con.VK_CONTROL,))
            G.time.sleep(0.4)
            tap(win32con.VK_RETURN)
            enter_pressed = True
            want = str(text).strip()
            for _ in range(8):
                G.time.sleep(0.5)
                try:
                    msgs = self.db.get_messages(chat_username or chat_display_name, limit=5) or []
                except Exception:
                    msgs = []
                for m in msgs:
                    try:
                        if float(m.get('create_time') or 0) <= t_start:
                            continue
                    except Exception:
                        continue
                    if str(m.get('content') or '').strip() == want:
                        return True
            # 回车已经按了：消息可能已经发出去，只是数据库 WAL 没同步到（2026-12-15 早上就是这么重发了一遍）。
            # 返回 'unconfirmed'（truthy）：调用方按“已发出”记账，但绝不换通道再发一次；避免同一条发两遍。
            G.log_error('键盘通道：按键发了，但数据库里没确认到（可能 WAL 未同步或发到了别的会话）；按“已发出/未确认”处理，不再换通道重发')
            return 'unconfirmed'
        except G.ChatIdentityError:
            raise
        except Exception as e:
            G.log('键盘通道按键失败：', repr(e))
            return 'unconfirmed' if enter_pressed else False
        finally:
            restore_clip(saved_clip)

    def send_text(self, text, chat_display_name, chat_username='', force=False, quote_text=None):
        if chat_username and chat_username in self.dead_chats:
            G.log('跳过已失效的会话：', chat_display_name)
            return False
        if chat_username and (not self.group_is_alive(chat_username)):
            self.dead_chats.add(chat_username)
            G.log('群里已经没有我了（被移出？），以后跳过：', chat_display_name)
            return False
        if not self.account_send_allowed('发送'):
            return False
        with self.send_lock, G._SendStateScope(len(text)):
            if not self.sticker_quarantine_allows(chat_username, chat_display_name):
                return False
            t_start = G.time.time()
            allow_mark_dead = True
            # UIA 树已经不可用时，先试键盘通道：否则每条消息都要在
            # UIA/OCR 上各等 25 秒，等完 gate 字节又被微信重置了。
            _uia_off = True
            try:
                _uia_off = self.gui is None or self.gui._get_uia() is None
            except Exception:
                _uia_off = True
            if _uia_off and G.KEYBOARD_FALLBACK:
                try:
                    _kres = self.keyboard_send(text, chat_display_name, chat_username)
                    if _kres is True:
                        G.log('发送成功（键盘通道，UIA 离线）→ %s' % chat_display_name)
                        return True
                    if _kres == 'unconfirmed':
                        # 回车已经按下：当成已发出，但不再走 UIA/OCR/后台重发（否则同一条会发两遍）
                        self.fail_streak.pop(chat_username, None)
                        G.log_warn('键盘通道：已按回车发出，但数据库没确认到（WAL 未同步/可能发错会话）；按“已发出”处理，不再换通道重发，避免重复 → %s' % chat_display_name)
                        return True
                except Exception as _e:
                    G.log('键盘通道失败（继续走原流程）：', repr(_e))
            # UIA 被禁用（例如微信风控后 uiaGate=false）时，前台通道会在 ensure_window
            # 上反复等 20+ 秒，消息看起来像卡住。先把零焦点后台通道试一次：
            # 它用窗口消息打字 + 点发送，不依赖 UIA 树，失败再走前台。
            if (G.os.environ.get('WHALE_UIA_GATE') == '0'
                    and G.BG_SEND.get('enabled', True)
                    and callable(getattr(self, '_bg_first_send', None))):
                if self._bg_first_send(text, chat_display_name, chat_username, t_start):
                    return True
            # 通道优先级：先前台（UIA → 键盘 → OCR），全部失败后才回退零焦点后台通道。
            # 前台通道有真实的焦点/按键确认，成功率和时序最稳；后台通道不抢前台，
            # 只作为兜底（wechat.bgSend.enabled=false 可整体关掉后台兜底）。
            with self.gui_lock:
                if self.gui is None:
                    G.log('初始化微信窗口驱动…（会抢一下焦点，约 5~10 秒）')
                    self.gui = self.WeChatGUI()
            self.bind_gui_window(self.gui)
            # 微信最小化/收托盘时，UIA 树是空壳：只切会话不会粘贴。发送前先恢复窗口。
            try:
                hwnd = int(self.ACCOUNT.get('hwnd') or 0) or self.find_weixin_hwnd()
                if hwnd:
                    self.normalize_window(hwnd)
            except Exception as e:
                G.log('发送前窗口整理失败（继续发送）：', repr(e))
            if quote_text and G.QUOTE_REPLY:
                G.SEND_STATE['start'] = G.time.time()
                try:
                    if self.with_window_on_top(lambda: self.gui.quote_msg(text, who=chat_display_name, target_text=quote_text, verify=False)):
                        G.log('引用回复成功 →', chat_display_name)
                        return True
                except Exception as e:
                    G.log('引用回复失败，回退普通发送：', repr(e))
            uia_available = False
            try:
                uia_available = self.gui._get_uia() is not None
            except Exception:
                uia_available = False
            for attempt in (1, 2):
                t_att = G.time.time()
                G.SEND_STATE['start'] = G.time.time()
                try:
                    _ures = self.with_window_on_top(lambda: self.uia_send(text, chat_display_name, chat_username))
                    if _ures is True:
                        self.fail_streak.pop(chat_username, None)
                        G.log('发送成功（%.1fs）→ %s' % (G.time.time() - t_start, chat_display_name))
                        return True
                    if _ures == 'unconfirmed':
                        self.fail_streak.pop(chat_username, None)
                        G.log_warn('UIA 已投递回车但结果未确认；按“已发出”处理，不再重试/换通道，避免重复 → %s' % chat_display_name)
                        return True
                    G.log('UIA 发送未成功（第 %d 次，%.1fs），准备重试' % (attempt, G.time.time() - t_att))
                except G.ChatIdentityError as e:
                    G.log_error('会话核对没通过，这条不发（%s）：%s' % (chat_display_name, e))
                    return False
                except Exception as e:
                    G.log('UIA 发送异常（第 %d 次，%.1fs）：%r' % (attempt, G.time.time() - t_att, e))
                G.time.sleep(0.5)
            if uia_available:
                if self.recover_uia('发送失败'):
                    try:
                        _ures2 = self.with_window_on_top(lambda: self.uia_send(text, chat_display_name, chat_username))
                        if _ures2 is True:
                            self.fail_streak.pop(chat_username, None)
                            G.log('重新激活 UIA 后发送成功（%.1fs）→ %s' % (G.time.time() - t_start, chat_display_name))
                            return True
                        if _ures2 == 'unconfirmed':
                            self.fail_streak.pop(chat_username, None)
                            G.log_warn('重新激活 UIA 后已投递回车但结果未确认；按“已发出”处理，不再换通道，避免重复 → %s' % chat_display_name)
                            return True
                    except G.ChatIdentityError as e:
                        G.log_error('会话核对没通过，这条不发（%s）：%s' % (chat_display_name, e))
                        return False
                    except Exception as e:
                        G.log('重新激活后仍失败：', repr(e))
                G.log('UIA 发不出去，跳过 OCR 兜底：', chat_display_name)
            else:
                G.log_throttled('uia-unavailable', 'UIA 不可用：先试键盘通道；如果一直这样，到启动器「诊断」页点「UIA 自检」看原因（常见：微信需要重新登录、鲸鱼娘不是管理员而微信是、微信缩在托盘）', ttl=600)
                G.log('UIA 不可用，走 OCR 兜底')
            if G.KEYBOARD_FALLBACK:
                G.SEND_STATE['start'] = G.time.time()
                try:
                    _kres2 = self.keyboard_send(text, chat_display_name, chat_username)
                    if _kres2 is True:
                        self.fail_streak.pop(chat_username, None)
                        G.log('发送成功（键盘通道，%.1fs）→ %s' % (G.time.time() - t_start, chat_display_name))
                        return True
                    if _kres2 == 'unconfirmed':
                        self.fail_streak.pop(chat_username, None)
                        G.log_warn('键盘通道：已按回车发出，但数据库没确认到（WAL 未同步/可能发错会话）；按“已发出”处理，不再走 OCR/后台重发，避免重复 → %s' % chat_display_name)
                        return True
                except G.ChatIdentityError as e:
                    G.log_error('会话核对没通过，这条不发（%s）：%s' % (chat_display_name, e))
                    return False
            if not uia_available:
                G.SEND_STATE['start'] = G.time.time()
                try:
                    with self.gui_lock:
                        try:
                            self.gui = self.WeChatGUI()
                        except Exception as e:
                            G.log('重建窗口驱动失败：', repr(e))
                    self.bind_gui_window(self.gui)
                    _box = {}
                    _ocr_cancel = G.threading.Event()

                    def _ocr_send():
                        try:
                            if _ocr_cancel.is_set():
                                return
                            _box['r'] = self.with_window_on_top(lambda: not _ocr_cancel.is_set() and bool(self.gui.send_msg(text, chat_display_name, True)))
                        except Exception as _e:
                            _box['e'] = _e
                    _th = G.threading.Thread(target=_ocr_send, daemon=True)
                    _th.start()
                    _th.join(8)
                    if _th.is_alive():
                        G.log('OCR 兜底 8 秒没返回（卡在截屏），放弃这条，等下次消息')
                        _ocr_cancel.set()
                        resp = False
                    else:
                        if 'e' in _box:
                            raise _box['e']
                        resp = _box.get('r')
                    if bool(resp):
                        self.fail_streak.pop(chat_username, None)
                        return True
                    # wechatauto 1.3 在“回车已按但数据库未确认/已尝试发送”时会明确返回失败但禁止重发；
                    # 这里必须同样按“已发出/未确认”处理，否则后面的后台通道会把同一条再发一遍。
                    try:
                        _rmsg = str(resp.get('message', '') if isinstance(resp, dict) else resp)
                    except Exception:
                        _rmsg = str(resp)
                    if ('已尝试发送' in _rmsg) or ('未确认' in _rmsg) or ('无法确认' in _rmsg):
                        self.fail_streak.pop(chat_username, None)
                        G.log_warn('OCR 通道：已操作发送但结果未确认（%s）；按“已发出”处理，不再走后台重发，避免重复 → %s' % (_rmsg[:80], chat_display_name))
                        return True
                    G.log('兜底发送失败：%s' % resp)
                except Exception as e:
                    G.log('兜底发送异常：%r' % e)
            # 前台通道（UIA / 键盘 / OCR）都没发出去，才回退零焦点后台通道。
            # 后台通道不抢前台，但依赖窗口消息与控件树，成功率不如前台，只作最后兜底。
            # wechat.bgSend.fallbackToBackground=false 表示宁可不发也不退回后台。
            if G.BG_SEND.get('enabled', True) and G.BG_SEND.get('fallback', True):
                G.SEND_STATE['start'] = G.time.time()
                try:
                    if self.bg_send(text, chat_display_name, chat_username):
                        self.fail_streak.pop(chat_username, None)
                        G.log('发送成功（后台兜底通道，%.1fs）→ %s' % (G.time.time() - t_start, chat_display_name))
                        return True
                except G.DraftDirtyError as e:
                    allow_mark_dead = False
                    G.log_error('发送暂停：%s' % e)
                    return False
                except G.ChatIdentityError as e:
                    G.log_error('会话核对没通过，这条不发（%s）：%s' % (chat_display_name, e))
                    return False
                except Exception as e:
                    G.log('后台兜底通道异常：', repr(e))
            if chat_username and allow_mark_dead:
                if G.time.time() - float(self.ACCOUNT.get('blockedAt') or 0) < 30:
                    G.log('账号窗口没确认，这条不算会话失效，先不发：', chat_display_name)
                    return False
                self.fail_streak[chat_username] = self.fail_streak.get(chat_username, 0) + 1
                if self.fail_streak[chat_username] >= 2:
                    self.dead_chats.add(chat_username)
                    G.log('连续发送失败，先停掉这个会话：', chat_display_name)
            G.log_error('发送最终失败，请把微信窗口保持在桌面、别最小化（这条 %d 字，正文不写日志）' % len(text))
            return False

    def _bg_first_send(self, text, chat_display_name, chat_username, t_start):
        """UIA 被禁用时优先走零焦点后台通道；成功返回 True，失败交给前台通道。"""
        try:
            if self.bg_send(text, chat_display_name, chat_username):
                G.log('发送成功（后台通道，%.1fs）→ %s'
                      % (G.time.time() - t_start, chat_display_name))
                return True
        except Exception as e:
            G.log('后台通道异常（继续前台）：', repr(e))
        return False

    def send_image_file(self, path, chat_display_name, chat_username=''):
        """发一张本地图片（B 站分享的封面卡片）。失败返回 False，调用方继续发文字。"""
        if not self.account_send_allowed('图片'):
            return False
        with self.send_lock:
            try:
                with self.gui_lock:
                    if self.gui is None:
                        self.gui = self.WeChatGUI()
                    self.bind_gui_window(self.gui)
                hwnd = int(self.ACCOUNT.get('hwnd') or 0) or self.find_weixin_hwnd()
                if hwnd:
                    self.normalize_window(hwnd)
                res = self.gui.send_image(str(path), who=chat_display_name, verify=False)
                ok = bool(res)
                G.log('图片发送%s → %s' % ('成功' if ok else '失败', chat_display_name))
                return ok
            except Exception as e:  # noqa: BLE001 - 图片失败不影响文字
                G.log('图片发送异常：', repr(e))
                return False

    def send_at(self, member, text, chat_display_name, chat_username=''):
        """在群里真 @ 某个成员（UI 选人），失败返回 False 让调用方退回普通发送。"""
        if not member or not text:
            return False
        if chat_username and (chat_username in self.dead_chats or not self.group_is_alive(chat_username)):
            return False
        if not self.account_send_allowed('@ 成员'):
            return False
        with self.send_lock, G._SendStateScope(len(text)):
            if not self.sticker_quarantine_allows(chat_username, chat_display_name):
                return False
            with self.gui_lock:
                if self.gui is None:
                    G.log('初始化微信窗口驱动…（会抢一下焦点，约 5~10 秒）')
                    self.gui = self.WeChatGUI()
            self.bind_gui_window(self.gui)
            try:
                ok = bool(self.with_window_on_top(lambda: self.gui.at_member(member, text, who=chat_display_name, verify=False)))
                if ok:
                    G.log('已 @ %s → %s' % (member, chat_display_name))
                    return True
                G.log('@ 成员失败（%s），改用普通发送' % member)
            except Exception as e:
                G.log('@ 成员异常：', repr(e))
        return False
