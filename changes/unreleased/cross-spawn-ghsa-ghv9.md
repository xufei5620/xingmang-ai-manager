## 开发

- 构建依赖审计在 main bc2ec2d 上变红：新出严重级公告 GHSA-ghv9-86vm-4v8m（cross-spawn 在 Windows 上经 cmd.exe 跑 `.bat` / `.cmd`
  时参数能注入命令，范围 `>=7.0.0 <7.1.0` 和 `<6.0.7`）。树里只有一份 cross-spawn 7.0.6，cross-env、electron-builder 的 builder-util、
  @electron/rebuild（经 @malept/cross-spawn-promise）都要 `^7.0.x`，所以 `npm update cross-spawn` 只改锁文件三行到 7.1.2，
  不加 overrides、不动审计规则和放行表。它只在开发依赖里，安装包里没有（`audit:production` 本来就是 0 条）。
  选 7.1.2 不选首个修复版 7.1.0：7.1.1 补上了命令名带引号或空格时仍会落到批处理的缺口；7.1.2 修了 7.1.0 起把 PATH 里找到的
  批处理按带引号的名字去跑、`%~dp0` 变成当前目录的回归，npm 在 `node_modules/.bin` 里生成的 `.cmd` 正是靠 `%~dp0` 找脚本，
  停在 7.1.0 / 7.1.1 会让 Windows 上 `cross-env … vite build` 这类脚本找不到文件。7.0.6 到 7.1.2 的包内差异逐行看过，
  只动 `lib/parse.js`、`lib/util/escape.js`、`lib/util/readShebang.js`、`lib/util/resolveCommand.js`，没有安装脚本、没有新依赖，
  发布者仍是原维护者。
