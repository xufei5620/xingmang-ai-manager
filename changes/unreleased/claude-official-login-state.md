## 开发

- Claude Code 用官方账号时，配置框和新手引导不再拿邮箱判断登没登录（它的邮箱不在读得到的配置里，登录好的也一律写「待登录」）：
  主进程在 Claude 没填密钥、没填地址时按登录记录（`inspectOfficialLogin`，`~/.claude.json` 的 `oauthAccount` / `primaryApiKey`、
  `.credentials.json` 的 `claudeAiOauth`）给配置摘要加 `officialLoginPresent`，只带是非、不带邮箱和令牌；两份记录有一份读不出来时为
  null，界面写「登录状态未确认」。`.credentials.json` 里只有连接（MCP）自己的登录令牌时不再算登录了 Claude 账号（#2375 B09，
  yoyo「Claude登录状态」）。
