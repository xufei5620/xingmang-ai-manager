## 开发

- Codex 文件夹权限检测（0.2.27 发版前复查 K2）：`config-files.ts` 的 `codexPermissionControl` 以前把 `approval_policy = "never"` 一律判成「受限」，
  而 #2370 起当前账号模板写的就是「never + 完整访问」，于是每个客户都被判成受限。现在 never 配 `danger-full-access` 判「可用」，
  配沙箱（工作空间写入、只读）或没写沙箱的照旧判「受限」。新界面没用这个字段，客户看不到变化；冻结的旧界面配置框那一行会跟着显示对。
