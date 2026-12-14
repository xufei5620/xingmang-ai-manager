## 开发

- 首页大卡上命令行工具和 Codex 桌面端那颗安装按钮跟着登录门槛换成「登录后安装」「充值后安装」（`Home.tsx`，`gatedInstallLabel`）。
  #2368 换了工具卡、引导和大卡上外部客户端、Antigravity 那几颗，漏了这一颗：没登录或余额为 $0 时它仍写「安装 Claude Code」，
  点了被拦、弹登录或充值，字跟结果对不上。手动安装（安装指南）的照旧。新加用例 `words the big card's install button…`，改之前红。
  0.2.27 发版前复查第 2 块。
