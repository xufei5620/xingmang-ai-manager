## 开发

- 新增 `electron/remote-control/`：绑定和配对、收消息和指令、批准卡片、发送编号（先写盘再交出去）、换账号和退出、通知。渠道、凭据加密、脱敏、切分沿用 `electron/codex-remote-*`；凭据和绑定的人仍在 `<userData>/codex-remote/`，格式不变。
- 手机上的每一句都交给对话服务的内部入口（`HostedChatPort`，来源 `remote`，权限 `ask-every-write`）。
- 经典界面那套和这一套只能开着一套：`CodexRemoteService` 打开渠道前也看 `sharedRemoteSystemLock`，另加 `newInterface` 选项（新界面里不自动打开、手动也打不开）。`main.ts` 接好了托盘、防睡眠和闲时装更新。
- 默认不给客户看（`remote-control/offered.ts`）：没开放时不联网、不连飞书微信，入口不出现，经典那套照旧。怎么打开写在 `docs/1.0/18-remote-control-wiring.md`。
- 清除登录记录时一并删掉 `<userData>/remote-control/`。
