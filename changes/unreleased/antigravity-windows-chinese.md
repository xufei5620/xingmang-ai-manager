## 用户

- 在 Windows 上从星芒打开 Antigravity 桌面端时，界面也将以简体中文显示。

## 开发

- `electron/antigravity-service.ts`：Windows 上「打开」Antigravity 桌面端不再交给资源管理器（`explorer.exe <路径>` 带不上启动参数），
  改成跟 Mac 一样由星芒直接起 `Antigravity.exe`（`detached`、不隐藏窗口），设置放在环境里直接交给它，没开着时带
  `--remote-debugging-port=<本机空口>`，起来以后复用 Mac 那套把随包词表的换字脚本送进窗口（yoyo 2026-12-04「反重力Windows中文」）。
  已经开着时不带口：第二个自己退出、把原来的叫到前面，原来那个是星芒这次运行里带口起的就照旧中文。从开始菜单、桌面打开的照旧英文。
  资源管理器那样打开原本多一层保险（万一没认出星芒是以管理员身份运行的，Antigravity 也不跟着提权），这层去掉以后跟打开命令行那条
  一样只靠 `assertSameUser`；yoyo 同一句确认里同意了这一条。
- `electron/antigravity-desktop-cdp.ts`：口归谁的核对在 Windows 上换成系统目录里的 `netstat -a -n -o`（I14，`trustedCommandEnvironment`，
  读法同 Codex 桌面端那份，多留一个地址好核只听本机）；每轮先只连一下 127.0.0.1 那个口（`isAntigravityDebugPortOpen`，什么都不发），
  有人在听了才跑 netstat，免得 Antigravity 起来的那十几秒里一遍遍列全机的连接。Mac 的 lsof 那条不变。不加新界面文字，没换成照旧英文、只记日志。
