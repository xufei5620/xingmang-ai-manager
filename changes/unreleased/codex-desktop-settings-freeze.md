## 用户

- 修复从星芒打开 Codex 桌面端后，设置中的「配置」「个性化」需等待数分钟才能打开的问题（Windows）；首次打开 Codex 时不再询问是否显示中文，默认显示中文界面。

## 开发

- Codex 桌面端设置页卡住（2026-12-02 yoyo 报，干净 Windows 机器真装官方 Codex 26.1120 / 26.1123 复现）：Codex 读到 Statsig 开关后，
  用密钥、没登 ChatGPT 的客户一打开设置，`hostId=durable` 那条连接每秒失败重连上百次，界面卡死 3～8 分钟。读不到开关就不卡。
- Windows 上没回答过中文补丁的，Codex 带官方中文资源、语言是中文或没设时默认打补丁（`codex-desktop-locale.ts` 的
  `shouldDefaultToCodexDesktopChineseRuntimePatch`，`provider-launch-service.ts`），不再弹那次询问（删掉
  `chinese-runtime-choice.ts` 和 App.tsx 里的对话框），也不替客户写答案；`'disabled'` 照旧不开端口。yoyo 2026-12-03
  亲手打字「同意 Codex 默认开调试口」，撤销 E-S3 那条「只有客户点了才开」。
- 这次要打补丁时启动路由不换票、不代取，直接让开关请求立刻失败（`codex-desktop-startup-route.ts` 的 `chineseByRuntimePatch`，
  新日志 `codex-desktop.startup-route.runtime-patch`），开着梯子的也一样。干净机器上实测：中文、第一屏 11 秒、补丁 9 秒打上、
  打开设置 0 次重连。
- 状态文件关掉 `codex-desktop-chinese` 时回到改之前的样子；只是默认打补丁的不弹「中文界面已暂时停用」。OpenAI 修好那条重连后用它撤回。
  Mac 不变（没有这个补丁）。
- 只是默认打补丁的，Codex 已经开着时点「打开」不再提示「中文设置已保存…请重启应用」（`CodexDesktopLaunchOptions.chineseByDefault`，
  只在主进程里传）：多半是上一次从星芒打开时已经打上了。自己点过「启用中文界面」的照旧提示。
