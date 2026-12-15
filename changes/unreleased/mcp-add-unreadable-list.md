## 开发

- 插件页「自定义连接」和「装到别的工具」加连接前，勾上的每个工具（连同当前这个）都现读一遍连接列表：有一个读失败、
  或只读出一部分（Claude Code 的 `~/.claude.json` / `.mcp.json` 读坏时，`capabilities.mcp.unreadScopes` 标出那几层），
  就整个不加，写「Claude Code 的连接列表未能完整读取，本次未添加。请重新加载后重试。」（工具名按实际）。以前读不到的
  当成没有同名，Codex、Grok 会把客户原来那条连同密钥换掉；当前这个工具只拿打开页面时那份（可能是旧的）查。
- 写的那一刻主进程再查一次：Codex 没装 CLI 或带请求头时在同一次写 config.toml 的排队里查（`mcpNameTakenOnWrite`），
  装了 CLI 时跑 `codex mcp add` 前现读 config.toml；Grok 在同一个目录里先问 `grok mcp list --json`，要装进去的那一层有同名、
  或问不出来都不写。有同名写「已有同名连接，未覆盖。请重新加载后核对。」。Claude Code 遇同名自己就拒绝，不另查。
  Codex 没装 CLI 时以前同名会整条换掉，现在不换了。#2375 B21，yoyo 12-15 回「全部按照推荐」（「连接读不到不加」）。
