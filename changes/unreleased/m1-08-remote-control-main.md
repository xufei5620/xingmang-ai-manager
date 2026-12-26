## 开发

- 新增 `electron/remote-control/`：绑定和配对、收消息和指令、批准卡片、发送编号（先写盘再交出去）、换账号和退出、通知。渠道、凭据加密、脱敏、切分沿用 `electron/codex-remote-*`，那几个文件没有改；凭据和绑定的人仍在 `<userData>/codex-remote/`，格式不变。
- 手机上的每一句都交给对话服务的内部入口（`HostedChatPort`，来源 `remote`，权限 `ask-every-write`）。内部入口还没合，`hosted-chat-port.ts` 先照它的接口抄了一份只含类型的声明，合了以后换掉。
- 领域 `remoteControl` 和页面 `PhoneHostPage` 已登记；`bootstrap/ui-domains/remote-control.ts` 写好了、没有登记，所以界面上没有入口。
