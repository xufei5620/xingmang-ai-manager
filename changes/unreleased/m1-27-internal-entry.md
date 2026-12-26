## 开发

- 新增 `electron/native-chat/internal/`：分工、群聊、自动任务、手机遥控用的对话入口，1.0 界面的 `main.ts` 已经接上，各领域从 `environment.hostedChats()` 拿。每个功能只拿到自己那一个 `HostedChatPort`，每次调用都带任务所属的账号和登录代次，对不上就拒绝，不发请求。自动任务、遥控的对话进首页列表；分工、群聊的存在单独的索引里，不进列表。每一轮的权限不写回对话设置，每一轮结束只报一次，并说明工具有没有真的关掉。
- Codex 适配器新增“每次写文件都先问”（`askBeforeEveryWrite`）：只读沙箱，Codex 回报的沙箱能写就不打开；拒绝时的原因经 `turn/steer` 告诉 Codex。Codex 目录、项目或系统里有命令规则的，不去分辨规则内容，一律当成“以后不再询问”，这类命令不受沙箱管，所以分工、群聊用单独的 Codex 目录，首页列表里的对话遇到这种情况直接拒绝（`codex/standing-approvals.ts`）。
- “每次写文件都先问”时，客户在 Codex 里装的外部工具（MCP）和钩子这一轮不加载，也不让它自己开帮手（帮手没法来问客户）；也不给命令开终端，运行中的命令收不到任何输入。
- Windows 上这一档每条命令都先问，只读的也问（Codex 的 `untrusted`）；Linux、Mac 照旧，只读的命令在只读沙箱里直接跑，别的都问。
- 新增 `internal/real-tools.test.ts`，设 `XINGMANG_REAL_TOOLS` 才跑，用 Codex 0.177.4 对着本机假模型核对以上几条，Linux、Windows 都跑过。
