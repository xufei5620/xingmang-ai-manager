## 开发

- Codex 桌面端默认给的中文补丁（#2268，客户没点过「启用中文界面」）在带调试口那一下起不来、退回普通打开时，
  不再报「本次未能切换为中文界面…重开 Codex 重试」（`codexDesktopChineseLocaleAfterPlainFallback`）。
  PowerShell 受限模式的电脑上那段启动脚本必定起不来（RELIABILITY-CHECKLIST R08），0.2.27 起这类客户每次打开都弹这句、
  重试永远没用；0.2.26 补丁要客户点了才打，他们什么都不弹。客户自己要过中文的照旧报。0.2.27 发版前复查第 3 块 D1。
