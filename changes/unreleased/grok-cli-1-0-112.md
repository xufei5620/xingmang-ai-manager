## 用户

- Grok CLI 推荐版本更新至官方最新稳定版 1.0.112，出图、生成标题仍使用当前账号。

## 开发

- 已验证版本名单：Grok 推荐版 1.0.92 → 1.0.112（接手 #2318，它原定 1.0.104；npm `latest`、`alpha` 与 xAI stable 现在都是 1.0.112）。
  本地假接口上与 1.0.92 对照重核出图地址（K1）、型号名单（K3）、标题型号（K4）、视频工具关着（K5）、钩子、装插件 `--trust`、
  扩展页用到的 plugin / mcp 命令、按编号接着聊，逐条相同；主链路冒烟两版请求一样。1.0.112 的 npm 安装脚本多建一条
  `~/.grok/bin/gork`，星芒 Linux / macOS 卸载时会留下它。`windows-latest` 上实跑钩子：没有 PowerShell 7 时 Grok 用系统的
  `powershell.exe` 而不是 Git Bash（1.0.104 起就这样），提醒照常。依据见 `docs/CLI-VERIFIED-VERSIONS.md`；Grok 不在
  `cli-relay-probe` 范围里，`verifiedSites` 照旧为空。
