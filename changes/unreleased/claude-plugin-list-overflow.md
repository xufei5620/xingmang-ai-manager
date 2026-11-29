## 用户

- 修复插件页中 Claude Code 的插件列表无法显示的问题：已安装的插件与官方市场中可安装的插件均可正常列出。

## 开发

- Claude Code 2.1.330 的 `plugin list --available --json` 连带列出内置的整份插件目录（`anthropic-plugin-directory`，
  2026-11-29 实测 3784 条、2.27MB，一个市场都没加时也有），超过 2MB 命令输出上限，`list('claude')` 整张插件列表
  连已装的一起报「命令输出过多，已中止」。改成已装的用 `plugin list --json` 读，可装的按 `plugin marketplace list --json`
  给的位置读各个已加市场自己的清单（`claudePluginListWithMarketplaces`，`readBoundedUtf8File` 有界读、不跟符号链接），
  内置目录不再进来；某个市场读不到只少这一个市场、另记一条提醒。官方市场 317 条跟 `--available` 逐条一致，已装的照
  CLI 的做法不再算进可装（不拿清单版本比「可更新」）。上限没动。
