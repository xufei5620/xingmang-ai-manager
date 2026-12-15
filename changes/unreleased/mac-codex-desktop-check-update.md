## 用户

- Mac 上 Codex 桌面端卡片「…」里的「重新安装」换成「检查更新」：点了重新检测一遍，有新版时卡片上照常出现「可更新到 v…」。以前这一项点了没有任何作用。

## 开发

- Mac 上主进程查到 Codex 桌面端装着就直接返回（`installCodexDesktopOnMac` 回 `unchanged`），首页卡片「…」的「重新安装」是死路。
  Mac 上这一项换成「检查更新」（`tool-codexDesktop-check-update`，走 `onScan` 强制检测）；已经有新版时不给。Windows 不变。
  强制检测时 `inspectCodexDesktopUpdate(true)` 另叫存储桶版本缓存 `forget('codexDesktop')`，不然最长 6 小时内点了只重读装着的版本。
  接手 #2375（GPT）B06，yoyo 12-14 回「Mac检查更新」；main 上新加的单元用例和浏览器用例红、改后绿。
