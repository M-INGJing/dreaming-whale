# Windows 完整性标签导致 UIA/发送全挂（2026-12-03 现场）

## 现象

- 桥接日志：`热激活 UIA 失败：PID 1028 未找到 Weixin.dll`
- `SetWindowPos / MoveWindow 拒绝访问（error 5）`
- `uia=false`、`accountOk=false`，所有发送通道失败
- 上游原版 `bridge/tools/uia_selftest.py` 同样失败（与我们的改动无关）

## 根因

`C:\dev` 整棵树带有 **Low Mandatory Level（低完整性）** 标签：

```
icacls C:\dev                          → Mandatory Label\Low Mandatory Level:(OI)(CI)
icacls ...\runtime\python\python.exe   → Mandatory Label\Low Mandatory Level
icacls ...\WhaleLauncher.exe           → Mandatory Label\Low Mandatory Level
```

从带 Low 标签的映像启动的进程一律以 Low 完整性运行。微信是 High，于是：

- UIPI 拒绝 Low → High 的窗口操作（`SetWindowPos error 5`）；
- Low 进程读不到 High 进程的模块（`未找到 Weixin.dll`）；
- `OpenProcess`/`OpenProcessToken` 被拒，gate 字节写不进去，`mmui` 树不物化。

与微信版本、wechatauto 版本、RDP 断连、是否管理员都无关——提权也救不了 Low 标签。

## 修复

```
icacls "C:\dev\dreaming-whale\WhaleLauncher.exe" /setintegritylevel High
icacls "C:\dev\dreaming-whale\runtime\python\python.exe" /setintegritylevel High
icacls "C:\dev\dreaming-whale\runtime\node.exe" /setintegritylevel High
icacls "C:\dev\dreaming-whale" /setintegritylevel "(OI)(CI)High"
```

修复后桥接自报 `IL=0x3000`，日志出现：

```
UIA 自检：微信 4.2.1.11 物化成功（Weixin.dll+0xb622778），gate 字节 0 -> 1
发送通道预热完成（UIA 可用，主窗类名='mmui::MainWindow'）
```

数据库回读确认机器人真的发出消息（sender=机器人账号）。

## 自查

桥接启动日志里有一行：

```
[compat] ... 本进程 IL=0x3000 elevated=1
```

`IL` 不是 `0x3000` 就会打印警告。完整性对照：Low=0x1000、Medium=0x2000、High=0x3000、System=0x4000。

## 注意

给仓库目录设 High 继承后，**较低完整性的进程不能写这些文件**（`(NW)` 拒绝向上写）。
如果 node/ffmpeg 等也被从 Low 标签启动，会报 `EPERM: operation not permitted`；
把它们（`runtime\node.exe` 等）同样提到 High 即可。