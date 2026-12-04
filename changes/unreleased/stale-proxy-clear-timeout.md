## 用户

- 修复在打开程序较多的 Windows 电脑上，检查页「清除此旧设置」和「删除这些设置」可能提示「操作失败」、设置未能清除的问题。

## 开发

- 检查页「清除此旧设置」失败（2026-12-04 yoyo 真机，0.2.25，界面落到兜底句「操作失败，请重试」）：清除脚本每删一个变量就调一次
  `[Environment]::SetEnvironmentVariable(..., 'User')`，它每次都向全部顶层窗口广播 WM_SETTINGCHANGE、每个窗口最多等 1 秒；
  清除和读设置共用 8 秒（`windowsProxyPowerShellTimeoutMs`）。推测是删两条拖过 8 秒被掐（那台机器的日志还没拿到）。
- `buildClearUserProxyScript` 普通模式改成直接删 `HKCU\Environment` 里的值、删完只通知一次（同 PATH、Antigravity 那几条脚本），
  受限模式那一段不动；清除这一步（读、删、核对）改给 20 秒（`windowsProxyClearPowerShellTimeoutMs`，同 Antigravity 的 20 秒）。
  `runPowerShell` / `readWindowsProxyScopes` 多一个可选的时限参数，缺省照旧 8 秒，检查页读设置不受影响。
- 删的那一步报错（含超时被掐）时再读一遍当前账号那一份：读到已经删掉的照常算清掉、本进程环境跟着改；还在的、再读也读不出来的报原来那个错。
- 同类的 `diagnostic-fixes.ts` 删「盖过当前账号的设置」也是逐条 SetEnvironmentVariable、共用 8 秒，这次没改（一个问题一个 PR）。
