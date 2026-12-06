## 开发

- Linux 版本卡「磁盘空间不足」的「查看清理方法」原来写死 `updateDiskCleanupDetail`，Linux 上展开的是 Windows「设置 → 系统 → 存储」和
  Mac「储存空间」那段（0.2.27 外部审查核实清单 三-3）。`tutorials.ts` 加 `updateDiskCleanupDetailFor(os)`（按系统挑步骤、接同一句收尾），
  `VersionCard.tsx` 按 `currentWindowOs()` 取；Linux 教程里那条也改用它，字一个没变。必须更新那层门早就分系统了，不用动。
- 浏览器夹具 `app-fixture.tsx` 认 `os=linux`（平台能力报 linux），`app-check.mjs` 加一条：Linux 展开文件管理器和回收站那段、Windows 照旧。
