## 开发

- Claude Desktop 被 CC Switch 接管时点「一键恢复」，恢复成了也弹命令行工具那边同一个「已恢复为当前账号」框
  （0.2.27 复查 L3，原来只有一闪而过的提示）。判断写成 `cc-switch-restore.tsx` 的 `remindsAfterExternalCcSwitchRestore`：
  点之前用的是 CC Switch 那份（`ccSwitchProfile`）、改用当前账号、主进程回 `switched` 才弹；要重新保存的
  `reconnect` 那一回不弹。不加「请先退出 CC Switch」那一问：CC Switch 退出时写回的那一套不含 Claude Desktop。
  没有新字、没有新通道。
