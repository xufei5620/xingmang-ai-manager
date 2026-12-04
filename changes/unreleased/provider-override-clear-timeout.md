## 开发

- 检查页「电脑中另行设置的工具地址或密钥」（`PROVIDER_ENVIRONMENT_OVERRIDE`）的「删除这些设置」和 #2277 修的「清除此旧设置」是同一类问题：
  `buildClearProviderOverridesScript` 普通模式每删一项就调一次 `[Environment]::SetEnvironmentVariable(..., 'User')`，每次都向全部顶层窗口广播、
  每个窗口最多等 1 秒，而 `clearUserProviderOverrides` 没传时限，用 `runPowerShell` 缺省的 8 秒，项多就被掐、判失败。没有真机日志，按同一机理推测。
- 普通模式改成直接删 `HKCU\Environment` 里的值、删完只通知一次；整台电脑那份只用只读打开的键看在不在。「在不在」只问值的类型（字符串类才算，
  同 `GetEnvironmentVariable` 的认法），连 PowerShell 进程里都不读值（值可能是密钥，I3）。受限模式那一段不动（本来就只通知一次）。
  这一步改给 20 秒（`clearProviderOverridesTimeoutMs`）。
- 删的那一步报错（含超时被掐）时，用新的 `buildFindProviderOverridesScript` 再查一遍这些名字在当前账号、整台电脑下各还设着哪几个（只答名字，两种语言模式都有），
  当前账号下已经没有的照常算删掉、本进程环境跟着改；还在的、再查也查不出来的报原来那个错。Windows 冒烟加了这条脚本在两种模式下的一步。
  客户那句并进了 `stale-proxy-clear-timeout.md` 的那一条。
