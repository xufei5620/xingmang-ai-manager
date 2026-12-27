## 用户

- 首页可以直接选还没装的 AI：输入框下面会出现“安装”，装好就能用。需要 Windows 授权时写清楚为什么要授权、不装会怎样；在“AI 智能体”装好以后，首页的提示跟着收起。
- 工具装好后会提示“已装好，可以开始对话”，按钮改为“开始使用”；网络短暂中断又恢复后，首页不再一直显示“暂时无法连接”。

## 开发

- `harnessRuntime.install` 做完也走 `noteToolsChanged()`：以前只有命令行工具和桌面应用会说，`first-run-service.ts` 的 `refreshInstall` 等不到。`agents-service.ts` 收到时一并重看 DeepSeek。
- 首页选没装的工具只在本地切换，不写进 `setDefaultProvider`：记成默认的话，新客户下次打开会自动装它。点了“安装”才由 `retryDefaultToolInstall` 记。
- 新增 `relay-reconnect-watch.ts`：账号和 AI 请求两条线路都没走通以后，又有请求走通或者健康检查通过，就和“电脑重新联网”一样叫各领域的 `online()`。不发额外的请求，也没有定时器；重读之后马上又没走通的，下一次从 30 秒起成倍隔开，最长 30 分钟。
- DeepSeek 的“开始使用”回首页时同时选中 DeepSeek；自动任务新建窗口的两处输入提示统一为“输入任务名称”“输入任务内容”。
