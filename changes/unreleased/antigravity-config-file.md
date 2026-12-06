## 开发

- Antigravity 的连接设置改写进它自己的设置文件 `~/.gemini/config/config.json`（Windows `%USERPROFILE%\.gemini\config\config.json`）顶层的
  `gateway`、`models` 两项（新文件 `electron/antigravity-config-file.ts`），不再写 Windows 用户环境变量、不再写 Mac 产品目录里的 `gateway.sh` /
  `gateway.fish`。来源：竞品报告第 1 条（CC Switch 4.0.45）。2026-12-06 在 GitHub 的 Windows x64、Mac arm64 临时机器上对本机假接口实测
  （agy 1.5.25、桌面端 2.38.0，run 47636699550、47637549236，没碰中转）：只写这个文件、一个环境变量都不设，命令行、从开始菜单快捷方式
  （父进程 explorer.exe）、Mac `open -a` 打开的桌面端都用它，Bearer 带的是文件里的密钥，菜单是官方那四行；拿掉 gateway 回到谷歌登录；
  `AGY_LLM_GATEWAY_*` 环境变量逐项盖过文件；开着的桌面端不重读文件；桌面端自己存这个文件时加 sidecars、plugins、userSettings 并把键按字母重排。
- 写法：只换 `gateway`、`models` 两项，别的键原样、先后照旧；`gateway` 整块换掉不留旁人的子项（别的工具留的 customHeaders 可能带别家的密钥）；
  两项已经一样（比较不看键的先后）就不写、不算改写过；读不懂的文件报错不重写。走 safe-local-data（I8）原子写、0600。撤只撤地址认得出是中转的那份。
  Windows 写设置不再起 PowerShell、不再广播 WM_SETTINGCHANGE（#2283 那次 20 秒被掐的红框从根上没了）。
- 迁移（`antigravity-service.ts` 的 `retireLegacySettings`）：0.2.25、0.2.26 留下的那份逐项盖过文件，升级后头一次首页检测在后台撤掉
  （Windows 先用 System32 的 `reg.exe query HKCU\Environment /v AGY_LLM_GATEWAY_URL` 问在不在，退出码 1 就不起 PowerShell）；认得出是星芒写的才撤，
  用当前账号且设置文件里还没有网关时先原样搬进文件（菜单按现在的规矩收成官方四行），搬了就发 `antigravity:settings-followed` 让界面重读两张卡。
  撤成了这次运行不再看；没撤成首页不重试，写、撤、跟的时候再试；撤不掉不挡写（星芒打开时设置直接放在环境里交给它），切回官方时撤不掉照旧报错。
  Windows 上撤了旧环境变量也记一次改写时刻（开着的那一份带着旧的，点「打开」请先关掉），撤的通知被时限掐断照旧在后台补发。
- Mac 终端启动文件那一段只剩把 `$HOME/.local/bin` 接到 PATH 最后（`ensureMacosAntigravityShellProfile`），以前那一段算已有、不改写；
  在装命令行、打开命令行时加，写不进只记日志。`~/.zprofile` 是 dotfiles 链接时打开命令行不再报错（agy 读自己的设置文件，用不上那一段）。
  去掉 `writeOptionsFor` / `startupFileOptional`。
- Windows 冒烟改成先种下旧版本写的四个值再读、补发通知、撤；另用真 `reg.exe` 核「在 / 不在」。
