## 用户

- 修复了在打开程序较多的 Windows 电脑上，安装 Antigravity 后可能弹出一长串错误信息的问题。

## 开发

- 装好 Antigravity 后写连接设置报错、提示里贴出整条 PowerShell 命令（2026-12-04 yoyo 真机，0.2.26 快修包；卡片当时已显示「当前账号」，
  日志证实是写设置那条 20 秒被掐、stderr 为空）：写完四个值要调 `[Environment]::SetEnvironmentVariable(..., 'User')` 广播 WM_SETTINGCHANGE，
  .NET 挨个窗口等、每个最多 1 秒、不跳过卡住的窗口，不回话的窗口多时撞上 `antigravityEnvironmentPowerShellTimeoutMs`（20 秒）。
  同 #2277（检查页清旧代理）。0.2.25 起就有。
- `electron/antigravity-windows-environment.ts`：写、撤那一步报错（含超时被掐、回答认不出）时再读一遍，四个值和要写的一字不差就算写成
  （撤：一个都不再和要撤的一样就算撤掉），并叫 `unannounced`；读不出来、对不上的抛原有的中文句子（「无法确认 Antigravity 的连接设置是否已写入，请重试」
  等），PowerShell 原话挂在 `cause` 上进运行日志，不再上屏。读那一步起不来同样换成「无法读取 Antigravity 的设置」。
  新加只通知、不改值的 `buildAnnounceWindowsAntigravityEnvironmentScript` / `announceWindowsAntigravityEnvironment`（两分钟时限，受限语言模式走 setx），
  `PowerShellRunner` 多一个可选时限参数。
- `electron/antigravity-service.ts`：收到 `unannounced` 时在后台补发一次通知（排队、不挡这一步），补发完再记一次改写时刻；Windows 上打开桌面端前
  等正在补发的那一次发完再交给资源管理器，免得打开的那一份读不到设置。装好后写设置失败的日志改记整个错（带 `cause`）。
- `src/renderer-v2/features/tools/antigravity.ts`：装完提示里的原因先脱敏，是中文的照接（再打码），不是的换成 yoyo 12-04 定的句子（确认词「红框换句」）：
  「Antigravity 已安装，但当前账号的连接设置未能写入。点击「打开」时将重新写入；如仍失败，请在「反馈与客服」页将报告发送给客服。」
- Windows 冒烟（`e2e/windows-powershell-probes-smoke.mjs`）加补发通知那一步，两种语言模式对照、不留值。
