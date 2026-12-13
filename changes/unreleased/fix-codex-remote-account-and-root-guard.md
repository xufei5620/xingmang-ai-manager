## 用户

- 切换或退出账号、将 Codex 切换为官方账号或更改其密钥后，手机遥控将改用新的设置，不再沿用原账号的对话；卸载时勾选「同时清除登录记录和聊天记录」，也将一并清除手机遥控保存的机器人登录信息与配对记录。

## 开发

- `CodexRemoteService` 新增 `resetCodexSession`，在切换/退出账号或改写 Codex 配置与来源（`saveConfig`、`saveCodexDeepSeek`、`switchToOfficialAccount`、`adoptRestoredConfig`、`setOfficialSourcePreference`、`replaceToolModel`）时停止常驻 `codex app-server`、清理 `threadId` 与进行中轮次并立即作废 60 秒脱敏密钥缓存；`resolveCodexRemoteAvailability` 补齐非 Windows 平台 `getuid() === 0` 的 `root` 拦截；`uninstall-cleanup.ts` 与 macOS 卸载清除登录记录闭环补删 `<userData>/codex-remote` 目录。
