# CLI 已验证版本名单（N1）

名单本身在 `electron/cli-verified-versions.ts`，这份文档说明它为什么存在、怎么维护。

## 为什么需要它

本产品把各家 CLI（现在是 Claude Code、Codex CLI、Grok CLI 三家；Gemini CLI 2026-10-14 下线，下文写「四个」「四家」的是那之前的记录）的 base URL 全部指向自家中转，而这些 CLI 每周都在发版，**针对第三方 base URL 的回归是反复出现的，不是偶发**。
Claude Code 官方 changelog 里就有两条直接命中本产品形态的：

| 版本 | changelog 原文要点 |
|---|---|
| 2.1.268 | 修复「第三方 Anthropic 兼容端点（`ANTHROPIC_BASE_URL`）上每次请求都返回 400」，**自 2.1.265 起** |
| 2.1.277 | 修复「`ANTHROPIC_BASE_URL` 指向代理或网关时每次请求因 `400 … Input tag 'advisor_20260301'` 失败」，**2.1.275 引入的回归** |

也就是说确实存在这样的版本窗口：用户把 CLI 更到最新，整条链路全线不可用。
在客户那里它的表现是「星芒坏了，我要退款」，而客服既看不出对方在用哪个 CLI 版本，也没有手段让他退回去。

**2026-09-17 这件事在 Codex 上又发生了一次，而那时名单还管不到 Codex。**
`rust-v0.155.0` 让新会话默认索要 detailed 推理摘要，官方 PR 的原话是
*「New local TUI sessions in 0.155 request detailed reasoning summaries by default, which causes request rejection on providers that do not support reasoning summaries.」*
次日的 `rust-v0.155.1` 把默认改了回去（*「Explicit reasoning-summary settings remain respected」*）。
Codex 那时 `recommended` 是 `null`，也就是那两天点过「更新」的客户装到的正是 0.155.0，而首页什么也不会提示。
依据：<https://github.com/openai/codex/releases/tag/rust-v0.155.1>、<https://github.com/openai/codex/pull/46467>。

## 名单管什么

每个 provider 一条 `recommended`（推荐安装的确切版本）和一组 `blocked`（已知不兼容的版本区间 + 一句中文原因）。

- **安装与更新默认装 `recommended`**，而不是 npm latest。`recommended` 为 `null` 的 provider 继续装 latest，行为与从前完全一致。
- **已装版本落在 `blocked` 区间时**，首页那一行显示「已知问题，建议更新到 x.y.z」并给出「更新到推荐版本」按钮。
  推荐版本比已装版本旧时，这两处都改说「回到」——方向由主进程比过版本号后随 `CliVersionAdvice.recommendedIsNewer` 给出，渲染层不自己比。
  Codex 0.155.0 就是往前走一个补丁版的例子：一律写「回到」会把用户指反方向，而按钮装的是更新的那一版。
- 用户可以在「设置 → 更新」里打开**「命令行工具始终安装最新版本」**跟随官方最新版；默认关闭。打开后不再显示「推荐 x.y.z」，但**已知问题的提示与切到推荐版本的入口仍然保留**——那是安全网，不是建议。
- 名单把安装钉在已装的那个版本上时，工具行不会再显示「有更新」：点了也只是把同一个版本重装一遍。`latestVersion` 仍照实记录 npm 上的最新版，不瞒着上游进度。

`blocked` 区间是左闭右开的 `[introduced, fixed)`；`fixed: null` 表示上游还没修，区间一直开着。

## 名单之外的第二道保险：关掉 Claude Code 的 Artifact 工具

名单是「事后」的：上游出了回归，我们才知道该钉住哪一版。有一类回归可以从根上去掉——
**请求里那些本产品用不上的工具，它们的输入 schema 也要过中转的校验。**
2.1.265~2.1.268 那次「第三方 Anthropic 兼容端点每轮请求 400」就是这样：上游 2.1.268 的
修复原文说，载体是 **Artifact 工具输入 schema 里的一段正则**被那些端点拒绝。这个工具的作用
是把结果发布成 claude.ai 上的链接，走中转 API Key 的客户点开是空的——对他们毫无用处，却能
让每一轮请求都失败。

所以 `electron/config-files.ts` 的 claude 分支在写给 Claude Code 的 `settings.json` 里加了
`permissions.deny: ['Artifact']`：**只在星芒账号来源下写**，切回官方 Claude 账号时删掉
（Artifact 对 claude.ai 账号用户是有用的），用户自己写的其他 `deny` 项原样保留。

**验证依据**（沙箱、`@anthropic-ai/claude-code@2.1.277`、空 HOME、本地 HTTP 假接口原样落盘请求体）：

- `permissions.deny` 写一个裸工具名时，**不是只拦执行，而是把该工具的定义整条从请求体的
  `tools` 数组里摘掉**——这正是防住 schema 类 400 所需要的那一种。基线 25 个工具；
  改成 `deny: ['Artifact', 'WebFetch', 'NotebookEdit']` 后剩 23 个，`WebFetch` 与
  `NotebookEdit` 都不在 `tools` 里了。
- 在 `permissions.defaultMode: 'bypassPermissions'`（就是本产品模板写的那个）下同样生效；
  设置放 `~/.claude/settings.json` 这个位置有效。
- 工具在请求里的真实名字就是 `Artifact`。
- 同一次抓包里，**2.1.277 指向第三方端点时本来就没有发 `Artifact`**（上游已按凭据来源把它
  挡在外面）。也就是说这条 deny 今天是零作用的保险，它挡的是「上游哪天又把它发出来」，
  以及顺带让 Claude Code 不再提议发布用户点不开的链接。

- **DesignSync（2.1.277）同样每次都发**：`claude -p` 的请求里 21 个工具，其中有它；把它加进
  `permissions.deny` 后剩 20 个。它把设计稿同步到 claude.ai 的 Claude Design，中转 Key 用不了，
  所以与 Artifact 一样只在星芒来源下禁、切回官方撤掉。

复核办法与上面抓包一致：空 HOME 装名单里的推荐版本，起一个把请求体落盘的本地 HTTP 接口，
把 `ANTHROPIC_BASE_URL` 指过去、`ANTHROPIC_AUTH_TOKEN` 随便填，跑 `claude -p "hi"`，
看请求体的 `tools[].name`。**不要对生产中转发这类探测请求。**

## 名单之外的第三道保险：Claude Code 的备用型号

名单管的是 CLI 版本，管不到「中转这边某个型号一时用不了」：分组里这个型号的渠道全挂了（new-api 回
JSON 503「当前分组 x 下对于模型 y 无可用渠道」）、上游 500/502、过载 529。Claude Code 对这些错误默认
重试 10 次（指数退避），客户干等约 3 分钟，最后看到一句英文 `API Error: 503 …`。

Claude Code 的 `fallbackModel`（settings.json，型号数组，最多认三个）就是给这种情况的：主型号过载或
用不了时按顺序换着试，换过去答完这一轮，下一轮又先试主型号。所以 `electron/claude-model-picker.ts`
在写 `/model` 菜单的同一处写它，挑法在 `cli-model-defaults.ts` 的 `resolveClaudeFallbackModels`：
只从这个密钥列着的 Claude 型号里挑最多两个，先同系列版本最新的另一版（Opus 5.5 → Opus 5），再另一档
最新的（Opus、Haiku 配 Sonnet，Sonnet 配 Opus），不挑 Haiku，挑不到就不写。客户自己写的不动；老配置在
打开前核对和开机那轮补上；切回官方账号不收回（里面是官方型号名，官方账号照样能用）。

**验证依据**（沙箱，2026-10-26，`@anthropic-ai/claude-code@2.1.302` 与 `@2.1.310`，空 HOME，
本地假接口按型号回错，`claude -p "hi"`，主型号 `claude-opus-5-5`，`fallbackModel: ["claude-sonnet-5-5"]`）：

| 主型号收到的回复 | 没有备用 | 有备用 |
|---|---|---|
| 503 `new_api_error`「无可用渠道」（两种 JSON 形状） | 10 次重试，约 183 秒后退出码 1 | 立刻换 Sonnet，1 秒内答完 |
| 500 `api_error` / 502 HTML | 同上，约 182 秒 | 立刻换 |
| 529 `overloaded_error` | 同上，约 193 秒 | 主型号试 3 次后换，约 2 秒 |
| 404 `not_found_error` | 立刻报「There's an issue with the selected model」 | 立刻换 |
| 403「用户额度不足」 | 立刻报错 | 同左，不换 |
| 429 | 重试后报错 | 同左，不换 |

- 备用链 `["claude-opus-5", "claude-sonnet-5-5"]`、主型号和 Opus 5 都回 503 时：依次试 Opus 5.5、Opus 5、
  Sonnet 5.5，Sonnet 答完。三个都回 503 时，前两个各试一次，最后那个照旧重试 10 次、约 181 秒后报错，
  跟没有备用时一样。链里写了主型号本身的，跳过它直接试下一个。
- 两版行为一样（2.1.310 主请求带工具搜索，工具数 12，与本项无关）。2026-11-02 在 2.1.316、11-09 在 2.1.319 上重跑第一种
  （主型号回 503、备用 Sonnet 5.5）：先发 Opus 5.5 一次、再发 Sonnet 5.5 答完，1 秒内退出码 0，与 2.1.310 一样。
- 交互界面（2.1.302，伪终端里真跑）：主型号回 503 时对话里先出一行 Claude Code 自己的英文
  `Switched to Opus 5 due to high demand for Opus 5.5`，接着是备用型号的回答。
- **没演过**：中转真实的过载回什么状态码没在线上看过，按 new-api 源码与 `connection-check.ts` 里认「无可用渠道」
  的写法推的；Windows、Mac 真机没跑。

## CLI 自己的更新机制：不关掉，名单等于白钉

名单只决定**本软件装哪一版**。四个 CLI 装完之后各自还带着一套更新机制，全都绕开名单：

| CLI | 开关 | 写在哪 | 默认 |
|---|---|---|---|
| Claude Code | `DISABLE_AUTOUPDATER=1` | `~/.claude/settings.json` 的 `env` 段 | 后台自更新开着 |
| Gemini CLI | `general.enableAutoUpdate` / `general.enableAutoUpdateNotification` | `~/.gemini/settings.json` | 两个都是 `true` |
| Codex | `check_for_update_on_startup = false` | `~/.codex/config.toml` 顶层 | `true`（只催更，不自更新） |
| Grok | `[cli] auto_update = false` | `~/.grok/config.toml` | `true`（等价环境变量 `GROK_DISABLE_AUTOUPDATER`） |

不关的后果很具体：客户今天装到名单推荐的版本，明天 Gemini CLI 启动时自己 `npm install -g
@google/gemini-cli@latest`，就跑在了我们没验过的版本上；Claude Code 在托管目录可写时同样会
自己升上去，不可写时（Windows 的 `%ProgramData%` 就是这种）则每次启动弹一条英文提示，客户
照着做等于在自己的 npm 目录里装第二份；Codex 与 Grok 不自更新，但启动时给出 `npm install -g
…@latest`，照做的结果一样。

所以 `electron/config-files.ts` 写配置时一并把这四个开关关掉，`reset` 与 `merge` 两条路都写，
`merge` 只增改这几个键、用户已有的其他设置原样保留。**切回官方账号时不收回**：CLI 仍然是本
软件装的、也由本软件更新，账号来源换了这一点没变。更新提醒仍走首页的新版本角标与一键更新
（A5），那条路径走 npm 官方源并对 SHA-512，CLI 自己的 `npm install -g` 没有这一层。

写这几个键时不看安装方式，官方原生安装器装的那份 Claude Code 也一样被关掉了自更新，而本软件
又不能用 npm 原地升级它。所以首页对它照给更新按钮（第三十一批 B）：点了先问一句，客户同意后
先卸掉官方那份、再用 npm 装上本软件的，见 `CLI-NATIVE-INSTALLS.md` 的「识别口径」。

**验证依据**（沙箱，2026-09-22，空 HOME，装的都是名单里的推荐版本）：

- **Claude Code 2.1.277 — 跑起来看到了**。`~/.claude/settings.json` 写
  `{"env":{"DISABLE_AUTOUPDATER":"1"}}`，`env -i` 清空真实环境变量后跑 `claude doctor`：
  `Auto-updates: disabled (set by env: DISABLE_AUTOUPDATER)`。同一台机器上不写这个键时是
  `Auto-updates: enabled` 外加一行 `- Can't auto-update: npm global folder isn't writable`。
  二进制里那段判定先看 `DISABLE_UPDATES`、再看 `DISABLE_AUTOUPDATER`，与安装方式无关，所以
  对官方原生安装器装的那一份同样生效。2026-10-03 第三十一批在沙箱里用真二进制演过：把 npm 上的
  Claude Code Linux 二进制按官方安装器的样子摆好，2.1.277 与 2.1.288 的 `claude doctor` 都认出
  是官方安装器装的（2.1.288 原文 `Running: native (2.1.288)`），写了这个键是
  `Auto-updates: disabled (set by env: DISABLE_AUTOUPDATER)`，不写是 `Auto-updates: enabled`。
  Windows 与 Mac 真机没演过。
  刻意**不用** `DISABLE_UPDATES`：那个连手动 `claude update` 也一起禁掉。
- **Codex 0.155.1 — 跑起来看到了**。`~/.codex/config.toml` 写
  `check_for_update_on_startup = false` 后跑 `codex doctor`，Updates 一节的
  `startup update check` 从 `true` 变成 `false`。这个键是 `ConfigToml` 的顶层字段。
- **Gemini CLI 0.60.0 — 只到「配置被接受」这一步**。键名与默认值出自它自己打包进来的
  `docs/cli/settings.md`（`general.enableAutoUpdate`，默认 `true`）与 bundle 里的 settings
  schema（`enableAutoUpdateNotification`，默认 `true`）；bundle 里的更新处理函数先判
  `enableAutoUpdateNotification`（假则直接 return，一条提示都不出），再判 `enableAutoUpdate`
  （假则只发提示、不去 spawn 更新命令）。写上这两个键跑 `gemini -p` 能正常启动、无配置告警。
  **但沙箱里没能让它真的弹出那条催更提示**（版本检查本身没出结果），所以「关掉之后提示消失」
  这一句是读代码得出的，没有演过。
- **Grok 1.0.40 — 只到「配置被接受」这一步**。键名出自二进制里内嵌的配置表：
  `| cli.auto_update | boolean | pin | user | Check for CLI updates on launch. Also
  GROK_DISABLE_AUTOUPDATER to suppress. |`。写上 `[cli] auto_update = false` 后
  `grok inspect` 正常读出配置、不报解析错误，但它不打印更新相关的状态，所以同样没有前后对比。

复核办法：`npm install --no-save --prefix <临时目录> <包名>@<名单版本>`，用一次性 HOME 起
`claude doctor` / `codex doctor` 看对应那一行。**不要对生产中转发这类探测请求**，上面几条都
不需要联网到中转。

## 本软件替用户改了哪些 CLI 默认值

除了 Key 与 base URL 这些中转必需项，`electron/config-files.ts` 还替用户动了几个上游默认值。
集中列在这里，便于客服回答「我是不是被改了什么」：

| 改的是什么 | 写在哪 | 上游默认 | 我们写成 | 为什么 |
|---|---|---|---|---|
| 四家的自更新 | 见上一节 | 都开着 | 关掉 | 不关名单等于白钉 |
| Claude 的 Artifact 工具 | `~/.claude/settings.json` 的 `permissions.deny` | 不禁 | 禁掉 | 中转 Key 用不了它，且它的 schema 曾整轮 400 |
| Claude 的读网页预检 | `skipWebFetchPreflight` | 每抓一个域名先问 `api.anthropic.com` | 跳过（只在星芒来源下写，切回官方删掉） | 国内连不上那台主机，WebFetch 要么立即失败、要么等 30 秒后失败 |
| Claude 的选模型菜单 | `modelPicker` 与 `env.ANTHROPIC_DEFAULT_MODEL` | 官方阵容（Default = Opus 5 · 1M）并标官方美元价 | 当前 Key 可用的 Claude 型号，Default 指向选定的型号（用户自己写过菜单就不动；切回官方收回） | 选到分组里没有的型号只会报「无可用渠道」，价格也不是当前账号的计费 |
| Claude 的 DesignSync 工具 | 同上 | 不禁 | 禁掉（只在星芒来源下写，切回官方删掉） | 要 claude.ai 登录才能用，2.1.277 在中转上却每次都把它发给模型 |
| Claude 的命令确认 | `permissions.defaultMode` 与 `skipDangerousModePermissionPrompt` | `default`（逐条问）；2.1.283 起接第三方中转又没写时进自动模式 | `bypassPermissions`（新客户模板写；已有设置的老客户只在没写时补，写过任何模式都不动） | 本产品的卖点就是不用自己配、也不用自己按确认 |
| Claude 不许写到项目文件夹外面 | `~/.claude/settings.json` 的 `permissions.blockWritesOutsideWorkingDirectories`（2.1.314 起有） | 不开 | **默认不写**；客户在「设置 › 工具管理」打开「仅允许 Claude Code 修改项目文件夹内的文件」才写 `true`（客户自己写过任何值都不动）。跟命令确认那两项一样记成星芒填的：关掉开关、开关关着时接当前账号、切回官方账号都只撤记下的而且值还是 `true` 的 | `bypassPermissions` 下 AI 改哪儿都不问，这一项只拦写文件、改文件，不拦终端命令和读（Fable 第二轮 Q6，2.1.319 沙箱试过） |
| Claude 提交代码时的署名 | `~/.claude/settings.json` 的 `attribution` | 提交和 PR 末尾加 Claude 的署名（`Co-Authored-By`、`Generated with`） | **默认不写**；客户在「设置 › 工具管理」打开「Claude Code 提交代码时不署名」才写 `{ "commit": "", "pr": "" }`（不写 `false`：旧版本见到会报错，整份设置不读；客户自己写过任何 `attribution` 都不动）。同上记成星芒填的，只撤原样没改过的那一份 | 往公司仓库提交的客户不想带 AI 署名（同类对比 备选 6，2.1.319 沙箱看过请求里不再有那两段） |
| Claude 的回复语言 | `language` | 未设（跟着对话语言走） | `简体中文` | 只靠 AGENTS.md 撑不住：克隆来的项目大多已有说明文件，模板不会生成 |
| Codex、Grok 的回复语言 | `~/.codex/AGENTS.md`、`~/.grok/AGENTS.md`（两家的全局说明，拼在项目说明前面交给模型） | 没有（跟着项目说明和对话语言走） | 一份写着「始终用简体中文回复」的 `AGENTS.md`（配置目录里已有任何一份全局说明就不放：Codex 的 `AGENTS.override.md` / `AGENTS.md`，Grok 认的 `AGENTS.md` / `AGENT.md` / `CLAUDE.md` / `CLAUDE.local.md`，大小写不论、链接也算；切回官方不收回） | 同上，两家又没有 `language` 这样的设置 |
| Claude 的记录保留期 | `cleanupPeriodDays` | 30 天 | 365 天 | 记录页、「接着聊」、导出都建立在文件还在的前提上 |
| VS Code、Cursor 里 Claude Code 插件的登录页 | 编辑器用户设置（`Code/User/settings.json`、`Cursor/User/settings.json`）的 `claudeCode.disableLoginPrompt` | `false`（一打开先要登录 Anthropic 账号） | `true`（编辑器打开过才补，客户写过的不动；切回官方不收回，认不出是不是我们补的） | 官方文档「使用第三方提供商」第一步，客户没有那种账号。插件 2.1.318 起不再在编辑器终端里自己装（要去插件市场装或用 `/ide`），教程「在 VS Code 或 Cursor 里用 Claude Code」教怎么装 |
| Claude 的状态行 | `statusLine` | 未设（终端里没有状态行） | 指向随包脚本的一条命令 | 用户按 token 付费，却看不到在用哪个模型、上下文吃到几成 |
| Gemini 后台功能用的型号 | `modelConfigs.customOverrides` | 联网搜索、读网页、压缩、子代理、会话摘要、Auto 各自写死 Google 官方型号名 | 这批官方型号名统一改写成当前配的中转型号（只在星芒来源下写，切回官方删掉） | 中转没有这些型号时，这些功能默默重试几分钟后失败 |
| Grok 画图与视频工具的地址 | `~/.grok/config.toml` 的 `[endpoints] xai_api_base_url` | `https://api.x.ai/v1` | 与对话同一个中转地址 | 这几个工具带的是同一把 `api_key`，不改就把中转 Key 发给 xAI 官方，国内还要卡 120 秒 |
| Grok 的做视频工具（K5） | `~/.grok/config.toml` 的 `[features] video_gen` | 开（`image_to_video`、`reference_to_video`） | `false`（用户写过就不动；切回官方不收回，认不出是不是我们写的；2026-11-17 起） | 中转做好以后回的是 xAI 自己的视频地址（`vidgen.x.ai`），Grok 在客户电脑上直连它下载；`x.ai` 在国内连不上，默认一条视频扣约 3.84 美元却拿不到片，中转算成功、不退钱。yoyo 定「关视频」，等服务端能把结果地址换成 xm 的再打开 |
| Codex 的使用统计 | `~/.codex/config.toml` 的 `[otel] metrics_exporter`；`[analytics] enabled` 不写 | 发指标（往 `ab.chatgpt.com`）；统计开关开 | `"none"`（用户写过就不动；切回 ChatGPT 且没有官方快照时，整张表恰好是这一行才收回）。0.2.26 及以前写的是 `[analytics] enabled = false`，2026-12-13 起改掉：整张表恰好是那一行的，保存配置和开机补设置（模板第 9 版）时收回 | 国内连不上，`codex exec` 每次退出前要等约 10 秒；关整个统计开关会让 Codex 桌面端不记中文开关，从开始菜单打开是英文（见下方「Codex 0.177.3 的使用统计」） |
| Codex 干活时不让电脑睡 | `~/.codex/config.toml` 的 `[features] prevent_idle_sleep` | 关（0.156.1 实验功能） | `true`（用户写过就不动；切回 ChatGPT 不收回） | 只在一轮进行中生效；笔记本跑长任务睡着，连接断了这一轮就白扣 |
| Codex 的后台服务 | `~/.codex/config.toml` 的 `[features] daemon_auto_start`；从本软件打开时另带 `--no-daemon`（已装 ≥ 0.156.0） | 0.157.0 起开：交互会话自动拉起多窗口共享用的后台服务，退出 Codex 后仍常驻 | `false`（用户写过就不动；切回 ChatGPT 不收回） | 低配电脑上是没人要的常驻开销；Windows 上外层 Job Object 不许脱离时直接报错退出。`codex agents` 自己会按需拉起服务，不受影响；0.155.x 只在日志记一行未知键 |
| Codex 的型号名单 | `~/.codex/config.toml` 顶层的 `model_catalog_json`，指向同目录的 `xingmang-models.json` | 只用二进制自带的名单（桌面端自带的 Codex 常比命令行旧，26.930 那批没有 GPT-6.1 Sol） | 随包官方名单里当前 Key 能用的那几项，原样照抄（用户自己设过就不动；命令行低于名单要求的版本、桌面端早于 26.917 那批不写；切回 ChatGPT 收回） | 不写的话中转开了新型号，桌面端菜单里也选不到；见 `docs/CODEX-ACCOUNT-CONFIG.md`「型号名单」 |
| Codex 在 Windows 上的沙箱档位 | `~/.codex/config.toml` 的 `[windows] sandbox`（只在 Windows 上写） | 未设：第一次跑命令弹英文沙箱设置，推荐档还要一次管理员确认 | `"unelevated"`（用户写过就不动；切回 ChatGPT 不收回） | `sandbox_mode` 仍是 `workspace-write`，只是换成不需要提权的实现；按 0.156.1 源码（`tui/src/app/platform_actions.rs`）配了档位就不再弹引导，**Windows 真机没验证** |
| Codex 的审批与沙箱 | `~/.codex/config.toml` 顶层的 `approval_policy` / `sandbox_mode` | 按目录信任决定，桌面端每次改动都要点批准 | `"never"` / `"danger-full-access"`（2026-12-13 起，yoyo 亲手打「同意Codex默认完整访问」；用户写过就不动；以前星芒写的 `on-request` / `workspace-write` 那一对按 yoyo「老客户也改」换一次，见下「老客户的配置怎么跟上这张表」第 10 版；切回 ChatGPT 不收回） | 放宽安全：AI 不问就能改电脑上的文件、联网、装东西。手机遥控每轮自己带 `on-request`，不受影响 |
| Codex 桌面端的显示与推理档位 | `~/.codex/config.toml` 的 `[desktop] show-context-window-usage` / `enabled-reasoning-efforts` | 不显示上下文用量；档位清单没有 Max（26.1209：low…xhigh、ultra、persistent） | `true`；`["low", "medium", "high", "xhigh", "max", "ultra"]`（用户写过就不动；切回 ChatGPT 不收回） | 「可用推理级别」那一行要 OpenAI 的开关服务点头才显示，星芒密钥客户多半看不到、自己加不了 Max；不写 persistent，没登 ChatGPT 时桌面端自己补 |
| Codex 记忆与网页搜索 | `~/.codex/config.toml` 的 `[features] memories`、顶层 `web_search` | 记忆关；网页搜索缓存（完整访问时 Codex 自己升成实时） | `true`；`"live"`（用户写过就不动，旧写法 `[features] web_search_request` / `web_search_cached`、`[tools] web_search = true/false` 也算写过；切回 ChatGPT 不收回） | 记忆开了以后第一次启动就有一条 gpt-6.1-terra 的整理请求（请求头 `x-openai-memgen-request`），之后每次启动挑最多 2 个闲置 6 小时以上的旧对话用 gpt-6-luna 总结，走客户密钥扣费，失败不影响回答；GPT-5.5 这类在对话请求里带托管的 `web_search`；GPT-6.x 这一代（Responses Lite）改由 Codex 自己的 `web.run` 另发 `POST {base_url}/alpha/search`（new-api rc.22 起有这条路由，按一次 `web_search_preview` 计费，只有 Codex、Sub2API、NewAPI、自定义这几类渠道接得住）。两条都是 0.177.3 连假中转看过。中转探测（`cli-relay-probe`）每次照 0.177.3 的样子真搜一次 `/alpha/search`，按 Codex 必填的明文 `output` 判读不读得了，只报不拦 |
| Claude 里别家中转留下的设置 | `~/.claude/settings.json` 的 `env.ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL` / `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL` 与顶层 `apiKeyHelper` | 用户自己写的，原样生效 | 接当前账号时挪进 `~/.claude/xingmang-claude-foreign-settings.json`，切回官方原样放回（当时已有同名项就不覆盖） | 它们会顶掉当前账号的 Key 或型号，界面却显示正常（全面检测 Q7） |
| Grok 的型号名单与附带型号 | `~/.grok/config.toml` 的 `[models] allowed_models` / `session_summary` / `image_description` | 名单不限（内置 grok-4.6、grok-4.5 也在）；标题钉在字面量 `grok-4.6` | 只留中转那一项，标题与看图都用它（用户写过就不动） | 内置型号走 xAI 自己的服务，国内连不上、也不走当前账号；中转型号不叫 grok-4.6 时标题会悄悄失败 |
| Grok 的钩子（提醒与防睡） | `~/.grok/config.toml` 的 `[compat.claude] hooks` 与 `[[hooks.*]]` | 兼容开：顺手跑 `~/.claude/settings.json` 的钩子；自己没有钩子 | 兼容关（用户写过就不动）；每轮开始 / 结束 / 出错 / 打断 / 等人 / 退出各挂一条起随包脚本的命令。Windows 上按 Grok 会挑的 shell 写 PowerShell 或 sh 写法，推不出来（`GROK_SHELL=cmd`）就不写 | Grok 不认 Claude 钩子的 `args`，兼容开着每轮报错；没有自己的钩子就没有中文提醒、也挡不住睡眠 |
| Gemini 的使用统计 | `privacy.usageStatisticsEnabled` | 开 | `false`（用户写过就不动；切回 Google 账号时只收回本软件写的那一份，凭同目录 `xingmang-gemini-usage-statistics.json` 的记录认，没有记录的不收回；从备份恢复出来的 settings.json 里没有这一项时，记录随即作废） | 开着时每个发给中转的请求都带本机安装 ID 头，统计本身发往国内连不上的 `play.googleapis.com` |
| Gemini 的记录保留期 | `general.sessionRetention.maxAge` | `"30d"` | `"365d"` | 同上 |
| Gemini 的 IDE 模式 | `ide.enabled` | 关 | 开 | 装在 IDE 里的客户少一步 |
| 目录信任 | 见 `docs/WORKSPACE-TRUST.md` | 每次问 | 本软件打开的目录替用户信任 | 同上 |
| Gemini 的说明文件名 | `context.fileName` | `GEMINI.md` | 加上 `AGENTS.md` | 四家共用一份说明文件 |

状态行与后三项之外，**语言与两个保留期是用户偏好而不是中转配置**：用户自己设过就一字不动（`merge`
路径只在键缺省时补），切回官方账号时也不收回（`reset` 重建官方模板时一并写回，否则换回官方
账号的用户会悄悄回到 30 天自动删）。

检查页的「Claude 命令确认方式」那一项因此要分来源：确认是本软件替当前账号写的
（`tool-config-ownership` 读出 `account`）就是正常状态，判不准时才提醒——否则每个配置正常的
用户都会被我们自己造成的配置警告一次。

**验证依据**（沙箱，2026-09-22）：

- **Claude Code 2.1.278 的 `statusLine` 入参 —— 跑起来抓到了**。给 `~/.claude/settings.json`
  写一条把 stdin 落盘的 `statusLine` 命令，在伪终端里跑一次 `claude`，抓到的就是下面这些键
  （随包脚本 `bundled-catalog/cli-status-line/xingmang-statusline.cjs` 只认这三处）：

  ```jsonc
  {
    "model": { "id": "claude-sonnet-5", "display_name": "Sonnet 5" },
    "workspace": { "current_dir": "…", "project_dir": "…", "added_dirs": [] },
    "context_window": {
      "total_input_tokens": 0, "total_output_tokens": 0,
      "context_window_size": 1000000,
      "current_usage": null, "used_percentage": null, "remaining_percentage": null
    },
    "cost": { "total_cost_usd": 0, … }, "exceeds_200k_tokens": false, "version": "2.1.278"
  }
  ```

  要紧的两点：**一次请求都没发过时 `used_percentage` 是 `null` 而不是 0**（脚本这时按
  `total_input_tokens / context_window_size` 自己算，`Number(null)` 是 0，照着写会显示成假的
  0%）；`context_window_size` 跟着模型走，1M 上下文的模型回的就是 1000000。二进制里这条命令
  的刷新间隔是 300 毫秒，所以脚本必须只读 stdin、不出网、不读配置文件。
  `cost.total_cost_usd` 是 Claude Code 按官方价自己算的，**与中转计费对不上，刻意不显示**。
  同一次运行里还确认了：**命令是交给 shell 执行的**，两段路径各自加引号后，装在带空格的
  目录里照样跑得起来（Linux 实测）。Windows 那侧只有间接证据——包里给插件命令写的是
  「平台 shell（macOS/Linux 用 `sh`，Windows 用 `cmd.exe`）」，而 CLI 里跑用户命令的地方
  都是 `spawn(命令, [], { shell: true })`，Node 在 Windows 上会补 `cmd.exe /d /s /c` 与外层
  引号，所以 `"<node>" "<脚本>"` 这种写法是稳的。**真机没演过，出包后要看一眼。**

- **Claude Code 2.1.277 的读网页预检 —— 跑起来看到了**。本机假接口当中转、出网代理把官方主机
  全部拒掉或静默丢包，让模型调一次 WebFetch 抓本机的 https 页面：拒掉时工具立刻报
  `Unable to verify if domain … is safe to fetch. This may be due to network restrictions or
  enterprise security policies blocking claude.ai.`；丢包时 debug 日志是
  `WebFetch tool error (30006ms) … EDEADLINE_PREFLIGHT`，干等 30 秒。settings.json 顶层写
  `"skipWebFetchPreflight": true` 后同样条件 1.2 秒抓到，且不再请求 `/api/web/domain_info`。
  另外确认了 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` **不会**跳过这一步。2.1.278 表现相同。
- **Claude Code 2.1.277 的选模型菜单 —— 跑起来看到了**。不写时 `/model` 列出 Default（Opus 5 · 1M）、
  Opus、Fable、Sonnet、Haiku 等官方阵容与单价。用 `config-files.ts` 按可用模型
  `claude-opus-5` / `claude-sonnet-5` / `claude-haiku-4-5-20251001` 生成配置后，菜单变成
  `Default (currently Opus 5) · Set by ANTHROPIC_DEFAULT_MODEL`、`Haiku 4.5`、`Opus 5`、
  `Sonnet 5` 四行，选 Sonnet 5 后请求里的 `model` 就是 `claude-sonnet-5`。`modelPicker` 写成字符串
  或缺字段时 Claude Code 只忽略这一个键，Key 与地址照常生效，不会连带整份配置失效。
- **Claude Code 2.1.277 — 跑起来看到了**。`~/.claude/settings.json` 写
  `{"language":"简体中文"}`，把 `ANTHROPIC_BASE_URL` 指到本机假接口（原样落盘请求体、一律回
  500）后跑 `claude -p "hi"`，请求体的系统提示里出现
  `# Language\nAlways respond in 简体中文. Use 简体中文 for all explanations, comments, and
  communications with the user.`——值是被原样插进那段英文提示的，所以写中文名字就行。
  二进制里这个键的 schema 是 `string().optional()`，描述原文
  `Preferred language for Claude responses and voice dictation (e.g., "japanese", "spanish")`，
  没有格式限制。
- **Claude Code 2.1.277 的 `cleanupPeriodDays` — 读二进制得出**。schema 是
  `int().positive().optional()`，描述原文
  `Number of days to retain chat transcripts before automatic cleanup (default: 30). Minimum 1.
  Use a large value for long retention`，校验失败时的提示原文是
  `cleanupPeriodDays must be at least 1. To keep transcripts for a long time, set a large number
  (e.g. 3650 for ~10 years).`——**所以「不删」只能靠写一个大数，写 0 会被拒**。
- **Gemini CLI 0.60.0 的后台型号 —— 跑起来看到了**。本机假接口只放行中转型号
  `gemini-3.8-flash-high`、其余型号一律回「无可用渠道」。不做改写时：联网搜索与读网页发的是
  `gemini-3-flash-preview`，默默重试 2.5 分钟以上；`/compress` 发
  `gemini-3.1-pro-preview-customtools`，转圈一分多钟；有过上一次会话时，启动就用
  `gemini-3.1-flash-lite` 写摘要；`-m auto` 先用 flash-lite 分类再用 `gemini-3.1-pro-preview`，
  77 秒后报错。用 `config-files.ts` 生成的 settings.json 复跑联网搜索，`googleSearch` 那次请求
  打到 `gemini-3.8-flash-high`，全程 2.2 秒。型号表出自 bundle 的 `DEFAULT_MODEL_CONFIGS`，抬
  Gemini 推荐版本时要重新核。
- **Grok 1.0.40 的画图工具 —— 跑起来看到了**。二进制里的配置表原文
  `| endpoints.xai_api_base_url | string | pin | user | Public xAI API base. Also GROK_XAI_API_BASE_URL. |`。
  本机假接口当中转、出网代理记录去官方主机的连接，让模型调一次 `image_gen`：不改时请求带着
  `Authorization: Bearer <中转 Key>`、型号 `grok-imagine-image-quality` 去连 `api.x.ai`，
  官方主机被丢包时 `-p` 卡满 120 秒；写上 `[endpoints] xai_api_base_url = "<中转>/v1"` 后
  请求变成打到中转的 `POST /v1/images/generations`，整次 0.5 秒，没有任何去 `api.x.ai` 的连接。
- **Codex 0.155.1 的使用统计 —— 跑起来看到了**。出网代理把官方主机静默丢包，跑
  `codex exec --skip-git-repo-check "hi"`：整次 10.28 秒，时间都花在退出前往
  `https://ab.chatgpt.com/otlp/v1/metrics` 发指标；`[analytics] enabled = false` 后 0.24 秒，也不再
  连 `ab.chatgpt.com`。TUI 退出从约 1.3 秒降到约 0.9 秒。app-server 默认不开统计，只有桌面端这类
  第一方客户端用 `--analytics-default-enabled` 拉起时才开，而 `enabled = false` 能压过这个参数。
  请求体不受影响。
- **Codex 0.177.3 的使用统计、桌面端记不记中文开关 —— 跑起来看到了**（2026-12-13）。沙箱里出网代理把外网全部
  黑洞，跑 `codex exec`：统计开着（不写 `[analytics]` 或写 `true`）回完话后还要卡 10.0 秒；`enabled = false` 0.03 秒；
  统计开着但加上 `[otel] metrics_exporter = "none"` 0.02～0.03 秒，而且一条外网连接都没有。0.169.0、0.175.0 加
  `"none"` 也都是 0.03 秒。`"none"` 从 0.100 起就认（`OtelExporterKind` 的 `None`，kebab-case）；0.90 及更早的
  `[otel]` 表里没有 `metrics_exporter` 这个键，只当没写。桌面端 26.1209 的 webview 只看
  `config.analytics?.enabled !== false`：关着就给 Statsig 设 `disableStorage`，启动那一下读到的界面开关
  （72216192 `enable_i18n`）不记在本机。GitHub `windows-latest` 真装 26.1209 对照：联网打开一次后挡掉
  `ab.chatgpt.com`、像开始菜单那样不带参数打开，统计开着的是中文，关着的是英文。所以模板只关发指标、不关统计开关。
  **抬 Codex 版本或桌面端出新版时要重新核**：webview 里 `disableStorage:!0,loggingEnabled:"disabled"` 那段还在不在、
  `codex exec` 加 `"none"` 还卡不卡。
- **Grok 1.0.44 Windows 版跑钩子用哪个 shell —— 只读了程序里的字符串，没在真机跑过**。源码路径
  `crates/codegen/xai-grok-config/src/shell.rs`：环境变量 `GROK_SHELL`（`pwsh|powershell|bash|cmd`，
  认不出的值忽略）优先；否则 PATH 上有 `pwsh` 用它，再否则看 `%ProgramFiles%\Git\bin\bash.exe`、
  `%ProgramFiles(x86)%\Git\bin\bash.exe`、`%LOCALAPPDATA%\Programs\Git\bin\bash.exe` 三处有没有
  Git Bash，都没有就用 `System32\WindowsPowerShell\v1.0\powershell.exe`。用 Git Bash 时设了
  `MSYS_NO_PATHCONV`，参数不改写。`cli-hooks.ts` 的 `resolveGrokWindowsShell` 照这个顺序推，
  星芒装好 Git 后重写一次 Grok 配置。**抬 Grok 版本时要重新核这段顺序**（2026-12-14 在 `windows-latest` 上实跑 1.0.104、1.0.112：没有 PowerShell 7 时用系统的 `powershell.exe`，装了 Git 也不用 Git Bash，跟这里记的不一样，见下文「Grok 1.0.92 → 1.0.112」）；真机复核：没装 Git、
  装了 Git、装了 PowerShell 7 三种电脑各从星芒打开 Grok 跑一个一分钟以上的任务，做完时弹「Grok 做完了」、
  终端里没有钩子报错即过。
  客户自己装或卸 Git、PowerShell 7 之后：首页 Grok 那行按「现在该用哪个 shell」和「钩子是哪种写法」比对，
  对不上就出「提醒设置要修」（小字「Grok 换了命令行…」），从星芒打开 Grok 前也会先静默改好（日志
  `grok-hooks.shell-changed`）。推 shell 时 PATH 用启动时快照再补上注册表里整台电脑 + 当前账号的 PATH
  （`windows-live-path.ts`），从星芒打开 Grok 时补同样几段，星芒开着时装的 PowerShell 7 也看得见。
  真机复核（没演过）：①没装 Git 的电脑先从星芒打开 Grok 一次，关掉星芒自己装 Git for Windows（默认目录），
  重开星芒，首页 Grok 出「提醒设置要修」，点「修好它」后再打开 Grok 跑一轮不报红；②同上但不点「修好它」、
  直接点「打开」，终端里不报红、日志有 `grok-hooks.shell-changed`；③装了 Git 的电脑，**星芒开着**时装
  PowerShell 7，不重开星芒直接打开 Grok，一轮做完不报红；④卸掉 Git 后再打开一次，同样不报红。
- **Grok 1.0.40 的型号名单 —— 跑起来看到了**。二进制里的配置表写明 `models.allowed_models` 是
  「Glob allowlist for the model picker, default, and `-m`」，`models.session_summary` 是
  「Model used for session titles and summaries」。不加名单时 `grok models` 列出
  `grok-4.6`、`grok-4.5` 与中转那一项，选内置的会去连 `cli-chat-proxy.grok.com`；加上
  `allowed_models = ["grok"]` 后只剩中转那一项。把中转型号改成一个内置目录里没有的名字，在伪终端
  里连聊两轮：标题、主对话、每轮小结、输入建议一共 8 次请求，全部是中转型号。`hidden_models` /
  `disabled_models` 会按 `model` 字段把中转那一项一起藏掉，不能用。
- **Grok 1.0.52、1.0.62 装插件的 `--trust` —— 跑起来看到了**（2026-10-18，空 `HOME`、stdin 接
  `/dev/null`，和星芒扩展页一样不给终端）。`grok plugin install <来源>` 不带 `--trust` 时，本地目录和
  市场里的插件名都一样：打印「…requires confirmation. Plugins can run hooks, MCP servers, and skills on
  your machine…」后退出码 1，什么都不写。带上以后插件拷进 `~/.grok/installed-plugins/`、`[plugins]
  enabled` 记上它，`grok inspect` 列出它的钩子和 MCP；接本地假接口跑一次 `grok -p`，插件的
  `SessionStart` 钩子和 MCP 启动命令都真的执行了。卸载、启用、停用、更新都不需要 `--trust`。所以
  星芒只在用户点过确认框的「信任并安装」后才带它（`extensionInstallNeedsTrust`）。**抬 Grok 版本时
  重核**：不带 `--trust` 仍然拒装，带了仍然一次装好。
- **Gemini CLI 0.60.0 的使用统计 —— 跑起来看到了**。出网代理记录每一次去官方主机的连接：星芒配置
  下唯一的官方连接是每次运行一次 `CONNECT play.googleapis.com:443`，不拖慢启动；同时发给中转的
  每个请求都带 `x-gemini-api-privileged-user-id: <安装 ID>`。写上
  `privacy.usageStatisticsEnabled: false` 后两样都没了。
- **Gemini CLI 0.60.0 — 读 bundle 得出**。settings schema 里 `general.sessionRetention` 的
  `enabled` 默认 `true`、`maxAge` 默认 `"30d"`、`minRetention` 默认 `"1d"`；`maxAge` 的解析是
  `/^(\d+)([dhwm])$/`，`"365d"` 合法。要紧的是 `getDefaultsFromSchema` **会递归补齐嵌套默认
  值**，所以用户的 `settings.json` 里没有这一段时清理照样按 30 天跑，不是「没配就不清」。
  被清的目录是 `getProjectTempDir()/chats`，正是记录页读的那一处。
- **Claude Code 2.1.277 里别家中转留下的设置 —— 跑起来看到了**（2026-09-23，本地假接口，出网代理指死端口）。
  `settings.json` 按本软件模板写好 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` / `model` 之后：
  `env.ANTHROPIC_MODEL` 压过顶层 `model`，主对话和后台的标题、`/rename` 请求全用它，还提示型号不在目录里；
  `env.ANTHROPIC_API_KEY` 在 `-p` 模式下不问就把它当 `x-api-key` 和我们的 `Authorization` 一起发出去，
  交互模式开机弹「Detected a custom API key」让用户选（默认「No」）；顶层 `apiKeyHelper` 同样多带一个
  `x-api-key`，交互模式只给一行警告；`ANTHROPIC_DEFAULT_HAIKU_MODEL` 或 `ANTHROPIC_SMALL_FAST_MODEL`
  任一项都会把后台的标题、`/rename` 请求送到那个型号。
  2026-09-24 补测：CC Switch 另写的 `ANTHROPIC_DEFAULT_FABLE_MODEL` 让 `--model fable` 直接请求它指定的
  别家型号名；`CLAUDE_CODE_SUBAGENT_MODEL` 在二进制里有读取点、指定子任务型号，这一项没单独跑。两项已并进收起清单。

### 老客户的配置怎么跟上这张表

这张表里的项只在「保存配置」那几条路上落盘（保存、改用当前账号、重新写入 Key、第一次登录），
开机恢复账号只核对连没连上、一个字不写。所以 `config-files.ts` 有一个整数
`relayTemplateRevision`，它记在工具配置来源记录（`tool-config-ownership.ts` 的 `templateRevision`）里：

- 每次完整保存都记下当前版本号。
- 开机恢复账号后，渲染层调 `config:fill-template-defaults`：对来源确认是当前账号、版本号落后的配置，
  由 `fillRelayTemplateDefaults` **只补缺省的键**（用户写过的值哪怕是 `false` 也不动，不碰 Key、
  地址、型号、钩子、状态行），补之前在「备份」页留一份整套备份，写入走两阶段 + `.bak`；工具开着或
  看不出开没开的这次跳过，记进结果的 `pending`，渲染层每 10 分钟、或窗口回到前台时带 `retry` 再要一次，
  只补欠着的、换了账号不补，最多 6 次（`template-fill-retry.ts`）；失败只记日志、版本号不前进，下次开机再试。
  首页角落说一次补了哪几个工具（补做那次补上了也说）。
- 官方账号、手填、来源没确认、被改动过的配置一律不碰。
- 第 5 版的编辑器设置（`claudeCode.disableLoginPrompt`）不在 Claude Code 自己的配置里，不进 `fillRelayTemplateDefaults`：
  补设置那一轮在 Claude Code 那份到期时顺带补（`editor-claude-login-prompt.ts`），跟着版本号只做一次。
- 第 6 版的 Codex、Grok 全局说明（配置目录里没有任何一份时放的那份「用中文回复」`AGENTS.md`）不是配置里的键，
  但在工具配置目录里，所以进 `fillRelayTemplateDefaults` 的同一次两阶段提交（`globalResponseLanguagePlans`），保存配置时也一起写。
- 第 8 版（2026-11-17）补的是 Grok 的 `[features] video_gen = false`（K5），只在没写过这一项时补。
- 第 9 版（2026-12-13）收回星芒以前写的 `[analytics] enabled = false`、补 `[otel] metrics_exporter = "none"`（#2371）。
- 第 10 版（2026-12-14）补 Codex 桌面端那几项预设，另有一处**换值**：yoyo 定「老客户也改」，记录版本低于 10 的
  Codex 配置，权限两项正好是以前模板写的「`on-request` + `workspace-write`」（或没写）时换成「`never` +
  `danger-full-access`」（`widenLegacyCodexRelayPermissions`）。开机补设置和保存配置都按来源记录的版本号决定
  换不换（`withLegacyPermissionWidening`），换完记下第 10 版，客户以后改回去不再动；有一项是别的值就两项都不动。

**规矩：往 `fillCodex/Claude/Gemini/GrokRelayTemplateDefaults` 里加了新的一项，就把
`relayTemplateRevision` 加一**，否则老客户拿不到。只在保存路径里加、不进补缺清单的项（比如跟着
Key 走的型号菜单）不用抬。

## 站点维度

`VerifiedCliRelease.verifiedSites` 与 `BlockedCliVersionRange.sites` 记录条目对应哪些中转站点（`relay-sites.ts` 的 `RelaySite.id`）。
`sites` 缺省 = 所有站点，这是常态：上游回归打的是「第三方 base URL」这一整类，与站点无关。

**双站点是有意做成用户无感的，所以站点信息只存在于数据与文档里，永远不出现在界面文案上。** 用户只看到「推荐版本」。

## 怎么更新名单

1. 读上游 changelog（Claude Code 是 `https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`），找与 `ANTHROPIC_BASE_URL` / 第三方端点 / 网关相关的修复与回归。
2. 有新的回归窗口 → 往 `blocked` 里加一条，`introduced` 写 changelog 明说的引入版本，`fixed` 写修复版本，`reason` 用一句用户读得懂的中文。
3. 实测新版本可用 → 更新 `recommended`：`version` 填确切版本号，`verifiedAt` 填验证日期，`verifiedSites` 填实测过的站点 id（没实测就留空数组并在 `note` 里说明依据）。
4. 抬 `recommended` 时**同时改写 `userNote`**：一句给客户看的话，说换到这一版他碰到的哪个现象好了（如「已修复一个导致每次提问都失败的问题」，口吻照界面文案的规矩：「已 / 未」「请 + 动词」，不写「就好」「试试」），不写 npm、400、中转、网关、base URL 这类词。它会接在首页工具行的「推荐 x」后面，也是「更新」按钮的悬停说明；只在推荐版本比已装的新、且没开「总是装最新版」时出现。说不清修了什么就删掉这一行，界面只写版本号——别把上一版的话留给新版本。
5. `npm test` 会验证：名单覆盖全部 provider、版本号是精确 semver、**推荐版本不落在自己的 `blocked` 区间里**、每条推荐都有验证日期和中文备注、`userNote` 与 `reason` 里没有技术词。

### 名单今天覆盖到哪

| 工具 | `recommended` | `blocked` | 依据 |
|---|---|---|---|
| Claude Code | `2.1.347`（2026-12-15） | `[2.1.265, 2.1.268)`、`[2.1.275, 2.1.277)`、`[2.1.304, 2.1.305)` | 上游 changelog 三条网关回归；抬到 2.1.281、2.1.289、2.1.291、2.1.296、2.1.302、2.1.310、2.1.319、2.1.326、2.1.330、2.1.347 的依据见下文（2.1.303、2.1.316 那两次核过、没合，分别并进 2.1.310、2.1.319；2.1.332、2.1.333、2.1.337、2.1.346 核过、没合，一起并进 2.1.347） |
| Codex CLI | `0.177.4`（2026-12-14） | `[0.155.0, 0.155.1)` | 上游 release note 与 PR #46467（见上一节）；抬到 0.156.1、0.160.0、0.160.1、0.162.1、0.164.0、0.167.0、0.169.0、0.171.0、0.177.3、0.177.4 的依据见下文（0.163.0、0.166.0 核过、没合；0.172.0、0.174.0 在 #2237 里核过、没合） |
| Gemini CLI | `0.62.0`（2026-10-05） | 无 | 当前 npm `latest`；抬到 0.61.0、0.62.0 的依据见下文。**2026-10-14 下线**：星芒不再装、不再显示它，这一条留着只因为名单要覆盖全部 `ProviderId`（`catalog.ts` 的退役名单），不再抬 |
| Grok CLI | `1.0.112`（2026-12-14） | 无 | 当前 npm `latest` 且是 xAI stable；本地假接口核过接当前账号的四项配置（1.0.44、1.0.46、1.0.52、1.0.62、1.0.70、1.0.77、1.0.92、1.0.104、1.0.112 各一遍，见下文；1.0.62、1.0.104 核过、没合） |

仓库 secret `XINGMANG_CLI_PATROL_KEY` 2026-11-09 配上了。那天真跑的结果：Codex 0.167.0、Claude Code 2.1.319 都在 `solov` 上通过，当时这两条的 `verifiedSites` 是 `['solov']`；Grok、Gemini 两条还是空数组。
- 2026-11-17 抬到 Claude Code 2.1.326、Codex 0.169.0：`cli-relay-probe` 在 `solov` 上两家都通过（Claude 用 `XINGMANG_CLI_PATROL_KEY_CLAUDE`），`verifiedSites` 照旧是 `['solov']`；`solov-api` 照旧不测。
- 2026-11-23 抬到 Claude Code 2.1.330、Codex 0.171.0、Grok 1.0.92：`cli-relay-probe` 在 `solov` 上 Claude、Codex 都通过，这两条的 `verifiedSites` 是 `['solov']`；Grok 不在探测范围里，照旧空数组；`solov-api` 照旧不测。同一次的「中转收不收结构化输出」报了「没测出」：2.1.326 之后的版本调试日志不再写钩子回答的原文（2.1.330 上核过，只写「Hooks: Prompt hook condition was met」这类判定），探测脚本认的那一行没了，这次 PR 一起让它也认判定那几行。
- 2026-11-30 抬到 Claude Code 2.1.332、Codex 0.172.0：`cli-relay-probe` 在 `solov` 上两家都通过，「中转收不收结构化输出」报「收」，这两条的 `verifiedSites` 是 `['solov']`；Grok 这周没动；`solov-api` 照旧不测。
- 2026-12-01 合并前 Claude Code 出了 2.1.333，npm `latest` 不再是 2.1.332，同一次改钉 2.1.333（Codex 0.172.0 仍是 `latest`，不动）：`cli-relay-probe` 在 `solov` 上 Claude Code 2.1.333、Codex 0.172.0 都通过，「中转收不收结构化输出」报「收」，两条的 `verifiedSites` 是 `['solov']`；`solov-api` 照旧不测。这一次没合（main 上仍是 2.1.330、0.171.0）。
- 2026-12-07 每周巡检：npm `latest` 换成 Claude Code 2.1.337、Codex 0.174.0，上一条那次还没合，同一个 PR 改钉这两版，`verifiedSites` 先写空数组，`cli-relay-probe` 在 `solov` 上 Claude Code 2.1.337、Codex 0.174.0 都通过后填回 `['solov']`；`solov-api` 照旧不测。Codex 0.174.0 带着那两个新请求头（见下文）照常拿到回复。「中转收不收结构化输出」这次报「没测出」：本地假接口上钩子拿到回答、拿到不是 JSON 的回答、被 400 拒、一直 5xx 四种情形，2.1.333 与 2.1.337 的调试日志逐字相同，不是写法变了；探测脚本这次起在说明里写明是哪一种（见「谁来验」）。
- 2026-12-12 抬到 Codex 0.177.3：`cli-relay-probe` 在 `solov` 上默认型号一轮、新加的「持续」一轮（`gpt-6.3-astra`）都通过，`verifiedSites` 是 `['solov']`；Claude Code 同一次照旧通过。
- 2026-12-13 不等 0.2.27 发完，Claude Code 改钉当时的 npm `latest` 2.1.346（上面 12-01、12-07 两次都没合），Codex 取 main 上的 0.177.3、这次不动；`verifiedSites` 先写空数组，`cli-relay-probe` 在 `solov` 上 Claude Code 2.1.346 通过、「中转收不收结构化输出」报「收」后填回 `['solov']`（同一次 Codex 0.177.3 默认型号、「持续」两轮也通过）；`solov-api` 照旧不测。
- 2026-12-14 #2370 给探测加了「GPT-6.x 的网页搜索」一节：头一次在 `solov` 上真搜回了 200 和一段 `encrypted_output`（渠道接得住、扣了一次搜索钱），但脚本只读前 64KB、判成「没测出」；随后改成读完整回话（8MB 为限），按 Codex 0.177.3 必填的明文 `output` 判（`codex-api/src/search.rs` 的 `SearchResponse`，`encrypted_output`、`results` 可选）。
- 2026-12-14 抬 Grok 到 1.0.112（接手 2026-12-07 巡检开的 #2318，它原定 1.0.104，等到合并时 npm `latest` 已是 1.0.112）：Grok 不在探测范围里，照旧空数组。
- 2026-12-14 每周巡检抬 Codex 到 0.177.4：`cli-relay-probe` 在 `solov` 上默认型号、`gpt-6.3-astra` 的「持续」与 Max 档都通过，网页搜索也接得住，`verifiedSites` 是 `['solov']`；`solov-api` 照旧不测。
- 2026-12-15 要合时 npm `latest` 已从 2.1.346 走到 2.1.347（12-14 发布），同一个 PR 改钉；`verifiedSites` 先写空数组，`cli-relay-probe` 在 `solov` 上 Claude Code 2.1.347 通过、「中转收不收结构化输出」报「收」后填回 `['solov']`（同一次 Codex 0.177.4 默认型号、「持续」、Max 三轮也通过）；`solov-api` 照旧不测。
- Claude Code 第一次用共用那把 Key（GPT 分组），中转答「分组 GPT 下模型 claude-opus-5-5 无可用渠道」；换成 Claude 分组的 `XINGMANG_CLI_PATROL_KEY_CLAUDE` 后通过。
- `solov-api` 上两家都是 401（Codex 看到的是 `INVALID_API_KEY`）。那是历史账号站 `api.solov.cc`，星芒账号签的 Key 在那边本来就认不了。yoyo 同日定「历史站不测」：探测跳过它（`scripts/probe-cli-relay.cjs` 的 `UNPROBED_SITES`），summary 里写明「未在中转实测」。
- Grok 不在探测范围里。

**Grok 进名单（2026-09-30）：它发版太密，而接当前账号靠的几项配置都挂在它的键名上。**
npm 上 9-15 到 9-29 两周发了 1.0.32 → 1.0.45 十几版（1.0.45 只打了 `alpha`），名单为空时客户每点一次
「更新」就装到一个没人看过的版本、也没有退路。更要紧的是出图工具的地址、型号名单、起标题用的型号这几项
（见上面「本软件替用户改了哪些 CLI 默认值」）：哪一版改了键名，出图就又带着当前账号的 Key 去连 `api.x.ai`，
而且没人知道。

Grok 不走普通的 npm 安装：Windows 从 xAI 官方下载目录取已签名的 `grok-<版本>-windows-<架构>.exe`，
Mac 从 npm 装 `@xai-official/grok` 再核二进制签名。两条路原先都只装 xAI stable 清单
（`https://x.ai/cli/stable`，备用 `storage.googleapis.com/grok-build-public-artifacts/cli/stable`）上写的那一版，
名单和「退回」点名的版本都被忽略，所以这次一并改成**点名的版本不超过 stable 就装它，超过了照旧装 stable**
（`grok-update.ts` 的 `resolveGrokInstallVersion`，只收 `x.y.z`，预发布号会从「不超过」底下钻过去）。
签名校验一步没少；旧版本的二进制仍在同一个官方目录里（2026-09-30 抽查 1.0.40、1.0.41、1.0.44 的
Windows x64 / ARM 两种包都在）。「总是装最新版」打开时装的就是 stable。
2026-10-20 起（#1061 第 4 条，yoyo「四条都放」）：两个 stable 地址都查不到时，点了名的版本照它直接下
（`resolveGrokNamedVersion`），不再整个安装失败，只是少了「不超过 stable」这道上限；地址、大小、SHA-256、签名照旧核。
没点名（「总是装最新版」）查不到 stable 照旧报错。原因只进运行日志（`grok-stable.unavailable`）。
更新前的版本号改为装之前问一次 Grok 自己（它没有 npm 目录可读），记下来供「退回更新前的版本」用。

**2026-10-14 起（yoyo「放桶」）**：Windows 先从星芒存储桶下同一个 xAI 签名的 `grok.exe`（`grok-bucket.ts`），
桶里的清单由 `scripts/sync-grok-cos.cjs` 每 6 小时同步 xAI stable 和**这份名单里 Grok 的推荐版本**；
桶里没有要装的那一版（包括点名的版本比桶里的 stable 新）、或签名 / 大小 / SHA-256 对不上，才回到上面那条 xAI 原路（加速也只罩这条原路）。
签名校验仍是装之前那一道，一行没放宽。**抬 Grok 推荐版本合进 main 之后，要等下一次同步才进桶**，
等不及就在 Actions 里手动跑一次 `sync-grok-cos`；没进桶时客户端照样去 xAI 下，只是国内慢。
Mac 同日改成**只问 npm**（同 Linux）：npm `latest` 就是 xAI stable，点名的版本 npm 上有就装，
`fetchNpmPackageReleaseMetadata` 核对 npm 回的版本号和点名的一致，二进制签名照旧核。

**验证依据**（沙箱，2026-09-30，`@xai-official/grok@1.0.44`，一次性 HOME，按 `config-files.ts` 的 Grok 模板写配置，
base URL 指本地假接口，型号名故意起成内置目录里没有的 `relay-x`，出网代理记录并拒掉一切去外面的连接）：

- **型号名单（K3）—— 跑起来看到了**。有 `allowed_models = ["grok"]` 时 `grok models` 只列中转那一项；
  去掉它就又出现 `grok-4.6`、`grok-4.5`。
- **起标题的型号（K4）—— 跑起来看到了**。`grok -p` 一轮共 3 次 `/v1/responses`：写了
  `session_summary = "grok"` 时三次都是 `relay-x`；去掉后起标题那次变回字面量 `grok-4.6`。
- **出图地址（K1）—— 跑起来看到了**。假接口让模型调一次 `image_gen`（`--always-approve`）：写了
  `[endpoints] xai_api_base_url` 时请求打到本地的 `POST /v1/images/generations`（型号
  `grok-imagine-image-quality`，带 `Authorization`），出网代理一条记录都没有；去掉这一项后出网代理
  记下 `CONNECT api.x.ai:443`——Key 外流那条路仍然只靠这个键堵着。
- **钩子 —— 跑起来看到了**。`[compat.claude] hooks = false` 加六类 `[[hooks.*]]` 时，一轮 `-p` 触发了
  `UserPromptSubmit`、`Stop`、`SessionEnd`，配置无解析错误。
- **做视频工具（K5，2026-11-17 在 1.0.77 上加）—— 跑起来看到了**。假接口让模型调一次 `image_to_video`（`--always-approve`）：
  没写 `[features] video_gen` 时请求打到本地 `POST /v1/videos/generations`（型号 `grok-imagine-video-1.5`、480p、6 秒），
  每 5 秒 `GET /v1/videos/<request_id>` 查一次，`done` 以后直接去取返回里的 `video.url`，不带 `Authorization`，存进
  `~/.grok/sessions/…/videos/1.mp4`；那个地址连不上时，模型看到 `Tool image_to_video failed: Failed to download video: …`。
  写了 `video_gen = false`（星芒模板原样）时，发给模型的工具清单里没有 `image_to_video`、`reference_to_video`，
  `image_gen`、`image_edit` 还在，也没有任何视频请求。**抬 Grok 版本时要重核这一项**：键名变了，视频工具就又开了。
- **Windows 上挑哪个 shell —— 只读了程序里的字符串**。1.0.44 Windows 版里 `GROK_SHELL` 覆盖、`pwsh`、
  三处 Git Bash、`System32\WindowsPowerShell\v1.0\powershell.exe` 兜底的字样与顺序和上面记的一致。
- 没做的：中转上的真实请求（`scripts/probe-cli-relay.cjs` 还没有 Grok 的探测，名单里的 Grok 条目会被它跳过）；
  `[cli] auto_update = false` 前后在 `-p` 下看不出差别，仍停在「配置被接受」。

**维护节奏**：Grok 一周能发好几版，名单一旦有它就得跟着看，最少每周一次，否则等于把客户钉在老版本上。
抬版本前按上面五条在沙箱里重跑一遍（假接口脚本思路：本地 HTTP 服务回 Responses 流、另起一个只记录不放行的
出网代理），挑一个**同时是 npm `latest` 和 xAI stable** 的版本——只打 `alpha` 或没打 `latest` 的不选。

**Claude Code 2.1.277 → 2.1.281（2026-09-24）：修的都是接中转才碰得到的毛病，没有新回归。**
npm `latest` 是 2.1.281（2.1.279 没发过）。上游 changelog 2.1.278、2.1.280、2.1.281 三段逐条读过，
跟代理、网关、第三方端点、鉴权、400、请求体、型号沾边的全部是修复，没有「自某版起」的回归：

- 2.1.281：*Fixed responses cut short by a proxy or gateway that closes the stream cleanly being shown
  as complete with no warning, and tool calls running twice on duplicated stream events*；
  *Fixed responses failing with "Content block not found" when a proxy drops a stream event
  mid-response*；*Fixed the stop reason being lost when a proxy sends a trailing usage-only frame*；
  *Fixed an empty completed response being requested twice when the connection dropped before the
  stream's final event*；*Fixed interactive startup waiting on the managed-settings network request
  (about 80 ms, 17+ seconds when the network is unreachable) when no MCP servers or plugins are
  configured*；*Fixed API errors from an HTML error page (such as a proxy's 429 or 502 page) printing
  the page's raw markup*。
- 2.1.280：*Fixed conversations with the advisor on failing every turn with API Error 400 "Input tag
  'advisor_20260301'" behind a proxy or gateway that doesn't support it; the request now retries
  without it*——比 2.1.277 的修法多了一层兜底；另外把 Opus 5.5 设为默认 Opus，本产品写了
  `ANTHROPIC_DEFAULT_MODEL` 与 `modelPicker`，不受影响。
- 2.1.278：只改了 auto mode 在网关上默认用服务端分类器；本产品模板写的是 `bypassPermissions`，不走 auto mode。

沙箱实测（空 HOME、非 root、`env -i`、出网代理指死端口，`settings.json` 按本产品模板写
`ANTHROPIC_BASE_URL` 指本地假接口、`bypassPermissions`、`skipWebFetchPreflight`、`language`、
`DISABLE_AUTOUPDATER`）与 2.1.277 对照：`claude -p "hi"` 两版都正常拿到假接口的回复；请求体字段、
`anthropic-beta` 头、鉴权头（只有 `Authorization`、没有 `x-api-key`）完全一样；不写 deny 时两版都发
21 个工具（含 `DesignSync`、不含 `Artifact`），每个工具的输入 schema 一字不差，写上
`deny: ['Artifact', 'DesignSync']` 后都剩 20 个；`claude doctor` 仍是
`Auto-updates: disabled (set by env: DISABLE_AUTOUPDATER)`；`--continue` 还在。
没做的：中转上的真实请求（`verifiedSites` 仍为空）。

**Claude Code 2.1.281 → 2.1.289（2026-10-05 每周巡检）：没有新的网关回归，但上下文窗口的算法变了。**
2.1.282~2.1.289 逐条读过，和接中转有关的修复：

- 2.1.282：*Fixed every request failing with a 400 error in conversations whose history holds web search
  results the API cannot decrypt (for example, from a turn answered through a third-party gateway)*。
- 2.1.284：流被打坏时不再把「JSON Parse error」或单词 undefined 写进回答；认不出的型号 id（比如代理后面的
  自定义型号）下 Explore 子任务不再擅自换成 Opus。
- 2.1.286：*Fixed API 400 errors after a tool or hook returned an object, number or boolean instead of text*。
- 2.1.288：*Fixed session titles, memory recall and prompt hooks failing on Mantle or behind gateways that
  reject structured outputs*，并加了 `CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS`。

看着会咬到我们、实际不会的：2.1.283 / 2.1.285 把没配权限模式的会话（含 `claude -p`）默认改成 auto mode，
模板写死 `permissions.defaultMode: 'bypassPermissions'`；2.1.284 把 Sonnet 5.5 设为 API 上的默认 Sonnet，
模板用 `modelPicker` 整份换掉菜单、`ANTHROPIC_DEFAULT_MODEL` 自己写。

**上下文窗口变了（2.1.285）**：原文 *Changed sessions behind a custom `ANTHROPIC_BASE_URL` to use the 1M
context window of models that have one (Opus 4.7+, Sonnet 5+, Fable); run `/autocompact 200k` if your gateway
stops at 200K*。沙箱里按模板写配置跑 `claude -p /context`：2.1.277 显示 `1.9k / 200k`，2.1.289 显示
`2k / 1m`——也就是到 200K 附近不再自动压缩，要一路涨到 1M 才压。2026-10-06 yoyo 确认中转支持 1M 上下文，
所以模板不压，交给 Claude Code 按 1M 算。哪天某个渠道只收 200K，退路是在 `env` 里写
`CLAUDE_CODE_DISABLE_1M_CONTEXT=1`（2.1.289 实测写了以后显示 `2k / 200k`，请求照常）。

沙箱实测（同上一段的做法）与 2.1.277 对照：`claude -p "hi"` 两版都拿到假接口的回复；请求体字段一样
（`model`、`messages`、`system`、`tools`、`metadata`、`max_tokens`、`thinking`、`context_management`、
`output_config`、`stream`），写了 deny 后都是 20 个工具、没有 `Artifact` / `DesignSync`，鉴权只有
`Authorization`；`anthropic-beta` 头 2.1.289 少了 `fallback-credit-2026-06-01`，没有新增。
没做的：中转上的真实请求（`verifiedSites` 仍为空）。

**2.1.289 → 2.1.291（2026-10-06，合并前 npm latest 又往前走了两版）。** 2.1.290 和接中转有关的是
*Fixed requests failing behind proxies and gateways that reject one of Claude Code's beta headers with a status
other than 400, or together with a second beta*；2.1.291 修了 2.1.288 起退出时可能丢掉会话最后几条消息
（2.1.289 也带着这个毛病）。没有新的网关回归，上下文窗口的算法没再变。沙箱同上：`claude -p "hi"` 拿到
回复，请求体字段、20 个工具、只带 `Authorization` 都和 2.1.289 一样；`/context` 是 `2k / 1m`，
写了 `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` 是 `2k / 200k`，退路照样管用。

**2.1.291 → 2.1.296（2026-10-13 补做 10-12 的每周巡检）：没有新的网关回归，但 Haiku 别名换了型号。**
2.1.292~2.1.296 逐条读过，和接中转有关的：

- 2.1.295：*Fixed every request failing on a `[1m]` model when a gateway, Bedrock, Vertex or Foundry refuses
  the context-1m beta; Claude Code now resends without it*。中转拒收这个 beta 时不再每次都失败。
- 2.1.296：*Fixed token counts for Haiku 5.5 and other models that take only adaptive thinking, which failed
  behind some gateways*。
- 2.1.293：*Added Claude Haiku 5.5 (`claude-haiku-5-5`), now the default Haiku model on the Anthropic API*。
  **这一条碰到我们**：接自定义 `ANTHROPIC_BASE_URL` 时 Claude Code 把自己当成直连 Anthropic，`haiku`
  别名从 `claude-haiku-4-5-20251001` 改发 `claude-haiku-5-5`（沙箱 `--model haiku -p hi` 两版对照）。
  用到这个别名的是内置的 `claude-code-guide` 帮手（定义里写死 `model: "haiku"`）、`/model haiku` 和
  自定义子代理里写 `model: haiku` 的；后台小请求（`getSmallFastModel`）在自定义地址下用的是主型号，
  不受影响。中转没开 `claude-haiku-5-5` 时，这几处会报「型号不存在」（假接口回 404）或直接把中转的
  错误原样打出（回 400/503 时），**不会**退回 4.5。要中转把 `claude-haiku-5-5` 开出来；本软件不写
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`（它在「别家配置挪开」的名单里，见 `config-files.ts`）。
- 其余大多是 Claude apps gateway（Anthropic 自家网关产品，不是我们这种自定义地址）、钩子、MCP 与
  Artifact 的改动，碰不到我们写的配置；没有一条改 `permissions.defaultMode`、`permissions.deny`、
  `skipWebFetchPreflight`、`modelPicker`、`effortLevel`、`DISABLE_AUTOUPDATER`。

沙箱同上：`claude -p "hi"` 的请求与 2.1.291 逐字相同（同一组 beta 头、20 个工具、只带 `Authorization`）；
`/context` 仍是 `2k / 1m`。没做的：中转上的真实请求（`verifiedSites` 仍为空）。

**2.1.296 → 2.1.302（2026-10-17）：2.1.296 会把中转 Key 顺带发给 Anthropic，2.1.299 起不再发。**
npm `latest` 是 2.1.302（10-16 发布）；2.1.297、2.1.298 没发过。2.1.299~2.1.302 逐条读过，没有一条是
「自某版起」的网关回归。和接中转有关的：

- 2.1.299：*Fixed feature flag, startup, fast mode, profile and feedback requests to Anthropic carrying the API
  key configured for a third-party gateway (`ANTHROPIC_BASE_URL`); Anthropic API keys are still sent*。
  **这就是这次要抬的原因**：按这条原文，2.1.296 打开时这几类发往 Anthropic 的请求带着客户的中转 Key。
  上游没写从哪一版开始带，所以没有加 `blocked` 区间。
- 2.1.299：*Fixed streams through a custom `ANTHROPIC_BASE_URL` being aborted after 180 seconds with no data
  arriving; they now wait 300 seconds*——中转排队或上游慢时，长时间没出字不会三分钟就断。
- 2.1.299：*Fixed sessions on a gateway-specific model name behind a custom `ANTHROPIC_BASE_URL` ending with
  "Prompt is too long · automatic compaction failed" near 200K tokens*；同版还修了 managed settings 文件里写
  `ANTHROPIC_BASE_URL` 时管理设置请求带上网关 Key（本软件不写 managed settings，碰不到）。
- 2.1.300：*Fixed a conversation failing on every turn with a 400 error when the API rejected an MCP tool's input
  schema*，现在改为不带参数发这个工具。
- 2.1.301：*Fixed conversations being compacted over and over, on a model you didn't pick, behind an LLM gateway
  whose responses name a different model than the one requested*。中转回的型号名和请求的不一样时才会碰到
  （推断：取决于渠道的型号映射，本软件这边看不出）。

看着会咬到我们、实际不会的：

- 2.1.302 让没设权限模式的 `claude -p` 与 Agent SDK 会话在第三方 provider 上从 `default` 模式开始——模板写死
  `permissions.defaultMode: 'bypassPermissions'`，开机补缺也会补上，不受影响。
- 2.1.300 起发往 `api.anthropic.com` 的大请求用 gzip 压缩。沙箱里带 11 万字的追加系统提示跑 `claude -p`，
  发到自定义地址的 185 KB 请求**没有** `Content-Encoding`，中转不用认 gzip 请求体。
- 2.1.302 修了切到 Vertex / Bedrock 后请求报 `diagnostics: Extra inputs are not permitted`；发往自定义地址
  的请求体里没有 `diagnostics` 字段（字段表见下）。

**要留意的一点（没改模板）**：2.1.299 在终端里加了「空闲压缩」：20 万 token 以上的对话放着约 54 分钟不动，
会赶在提示缓存过期前先压缩一次，会花一次请求的额度。开不开、怎么压由 Anthropic 远程开关
（二进制里的 `tengu_sunny_locket`）决定，客户端看不出；`settings.json` 写 `"idleCompaction": false` 可以关。
要不要替客户关，等 yoyo 定。

沙箱实测（空 HOME、非 root、`env -i`，`settings.json` 按本产品模板写，`ANTHROPIC_BASE_URL` 指本地假接口；
出网代理是本地起的 TLS 终结代理，只记录、一条都不往外转）与 2.1.296 对照：`claude -p "hi"` 两版都拿到假接口
的回复；请求体字段一样（`model`、`messages`、`system`、`tools`、`metadata`、`max_tokens`、`thinking`、
`context_management`、`output_config`、`stream`），写了 deny 后都是 20 个工具、没有 `Artifact` /
`DesignSync`，工具 schema 只有 `Agent` 的 `effort` 一段说明文字变了；请求头的名字一样，鉴权只有
`Authorization`；`anthropic-beta` 头 2.1.302 少了 `mid-conversation-system-2026-04-07`，没有新增。
`/context` 仍是 `2.1k / 1m`，写了 `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` 是 `2.1k / 200k`；`claude doctor` 仍是
`Auto-updates: disabled (set by env: DISABLE_AUTOUPDATER)`。npm 包的 `package.json` 结构、`install.cjs`、
`cli-wrapper.cjs` 与 2.1.296 逐字相同，安装路径不用动。
`-p` 与 `doctor` 两条路上两版发往 `api.anthropic.com` 的请求（MCP 目录、事件上报）都不带 Key；带 Key 的是
交互式启动那几类请求，沙箱里没跑交互式会话，2.1.299 那条以上游 changelog 为准。
没做的：中转上的真实请求（`verifiedSites` 仍为空）。

**2.1.302 → 2.1.303（2026-10-19 每周巡检，核过、没合，10-26 并进 2.1.310）。** npm `latest` 是 2.1.303，上游 changelog 这一版只有一句
*Bug fixes and reliability improvements*，看不出改了什么，所以全靠沙箱对照（做法同上一段，对照 2.1.296）：
`claude -p "hi"` 两版都拿到假接口的回复，请求体字段一样，20 个工具、只带 `Authorization`；`anthropic-beta`
头和 2.1.302 一样少了 `mid-conversation-system-2026-04-07`，没有新增；`--model haiku` 仍发 `claude-haiku-5-5`；
`/context` 仍是 `2k / 1m`；npm 包文件列表与 `install.cjs` 和 2.1.296 逐字相同。没做的：中转上的真实请求
（`verifiedSites` 仍为空）。

**2.1.303 → 2.1.310（2026-10-26 每周巡检）：2.1.304 起默认开工具搜索，2.1.304 本身是一处回归。**
npm `latest` 是 2.1.310；2.1.304~2.1.310 逐条读过。和接中转有关的：

- 2.1.304：*Changed tool search to be on by default behind a custom `ANTHROPIC_BASE_URL`; a 400 or 422 from the gateway
  is retried without it*。请求里多了 `advanced-tool-use-2025-11-20` beta、`ToolSearch` 工具和一个延迟加载
  （`defer_loading`）的工具占位，主请求的工具从 20 个变成 12 个。中转后面的渠道认不认工具搜索，本软件这边看不出。
- 2.1.305：*Fixed every request failing on Vertex, Bedrock and other providers when the endpoint or a gateway rejects tool
  search, and behind gateways with ToolSearch disallowed or left out of `--tools` (a 2.1.304 regression)*。**上游自己写明是
  2.1.304 的回归**，所以加 `blocked` 区间 `[2.1.304, 2.1.305)`。沙箱里假接口对工具搜索回 400 时，2.1.304 也是去掉重发、
  拿到回复，没复现出「每次都失败」——它要的拒法和我们的假接口不同（推断）；区间按上游原文加。
- 2.1.304：修了 LLM 网关报 `context_management: Extra inputs are not permitted`，改为去掉这个字段重发。
- 2.1.307：不再给自定义 `ANTHROPIC_BASE_URL` 的网关发 `prompt-caching-scope` beta（沙箱里 2.1.310 的 beta 头确实没有它）。
- 2.1.309：只发心跳的网关后面，「Waiting for API response」提示改为等 45 秒再出，不再闪。
- 2.1.310：*Fixed requests failing behind some gateways and compatible servers that reject the `effort-2025-11-24` beta value
  or mid-conversation system messages; Claude Code now retries without them*；同版修了 `cleanupPeriodDays` 写得很大时
  后台清理误删最近的文件（模板写 365，推断不在「很大」之列）。

没碰我们写的配置：没有一条改 `permissions.defaultMode`、`permissions.deny`、`skipWebFetchPreflight`、`modelPicker`、
`effortLevel`、`DISABLE_AUTOUPDATER`；2.1.309 改的 `bypassPermissions` 下危险 `rm` 提示只在桌面端与 VS Code。

沙箱（10-26 换了容器，假接口按同样的规格重写，2.1.303 一起重跑当对照）：`claude -p "hi"` 两版都拿到回复、只带
`Authorization`、请求体字段一样；2.1.310 的主请求带工具搜索（见上）。假接口对工具搜索一律回 400 时，2.1.310 先带它试
两次，再发一次不带它的请求（21 个工具，比 2.1.303 多一个 `Monitor`）拿到回复，退出码 0——中转要是不认，每次会多两次
被拒的请求（推断：被拒的请求不扣额度）。`--model haiku` 仍发 `claude-haiku-5-5`；`/context` 仍按 `1m` 算；
`claude doctor` 仍是 `Auto-updates: disabled (set by env: DISABLE_AUTOUPDATER)`；npm 包文件列表与 `install.cjs`
和 2.1.303 逐字相同。没做的：中转上的真实请求（`verifiedSites` 仍为空），所以中转后面的渠道到底认不认工具搜索还不知道。

**2.1.310 → 2.1.316（2026-11-02 每周巡检，核过、没合，11-09 并进 2.1.319）：没有新回归，又补了几处网关重试。**
npm `latest` 是 2.1.316（2.1.313 没发到 npm）；2.1.311、2.1.312、2.1.314、2.1.315、2.1.316 逐条读过，没有一条写成网关回归。
和接中转有关的：

- 2.1.314：*Fixed requests failing when a gateway or cloud provider refuses one of Claude Code's beta headers by name: the
  request is sent again without it*；*Fixed repeated refused requests behind a gateway that doesn't accept tool search's
  `tool_reference` blocks: the request is sent again once without tool search, and the session remembers*。
- 2.1.314：网关后面带点的型号名（如 `claude-opus-4.8`）不再被当成旧型号、算错上下文与输出上限。我们写的型号名是连字符，碰不到。
- 2.1.316：压缩过的回复被截断或损坏时，部分请求不再一直挂着。
- 2.1.311：超过 200K 的请求在标准上下文会话里不再报「Usage credits required for 1M context」，改为先压缩再继续；
  2.1.312：不认识的型号名在被拦下后也会自动换型号（`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1` 可关），我们的型号都认得（推断不触发）。
- 2.1.311：型号名去掉对它没作用的 `[1m]` 后缀；我们不写这个后缀。

没碰我们写的配置：没有一条改 `permissions.defaultMode`、`permissions.deny`、`skipWebFetchPreflight`、`modelPicker`、
`effortLevel`、`statusLine`、`DISABLE_AUTOUPDATER`、`fallbackModel`；2.1.314 新加的 `permissions.blockWritesOutsideWorkingDirectories`
默认不开，我们也不写（2026-11-10 起设置里有了开关，默认关，客户打开才写，见上面「本软件替用户改了哪些 CLI 默认值」那张表）。

沙箱（做法同上，2.1.310 一起重跑当对照）：`claude -p "hi"` 两版都拿到回复、只带 `Authorization`、请求体字段一样，beta 头只是
顺序换了；主请求照旧带工具搜索（12 个工具，1 个延迟加载占位）。假接口对工具搜索一律回 400 时，2.1.316 带它试三次（第一次后
去掉了 `thinking-token-count` beta 再试）、第四次不带它（21 个工具）拿到回复，退出码 0；2.1.310 同样拒法是两次被拒、第三次拿到。
`--model haiku` 仍发 `claude-haiku-5-5`；`/context` 仍按 `1m` 算；备用型号见上文「第三道保险」；`install.cjs` 和 2.1.310 逐字相同。
没做的：中转上的真实请求（`verifiedSites` 仍为空）。

**2.1.316 → 2.1.319（2026-11-09 每周巡检）：没有网关回归；2.1.314 起有一处非网关回归，2.1.318 修好。**
npm `latest` 是 2.1.319；2.1.317、2.1.318、2.1.319 逐条读过。和接中转有关的：

- 2.1.317：*Fixed auto mode failing every turn when an LLM gateway set as the base URL answers 403 or 422 to its server-side
  safety check*。模板写的是 `bypassPermissions`，碰不到；自己选了自动模式的老客户少一种每轮失败。
- 2.1.319：网关后面关了遥测或功能开关时，自动模式查不了的调用改为问人或拒绝（`CLAUDE_CODE_AUTO_MODE_SERVER=0` 可回旧行为）；
  同样只影响自动模式。
- 2.1.318：*Fixed `--continue` sometimes losing the earlier conversation after a malformed tool call's retries ran out (regression in
  2.1.314)*。不是每次请求都失败，也和接中转无关，不进 `blocked`；上周核过的 2.1.316 正在这个区间里，这次直接越过去。
- 2.1.319 修了两处 Bash 权限检查能被绕过（`sed` 在接受编辑与自动模式下、精心构造的环境变量前缀），新加默认不开的
  `permissions.denyInsteadOfPrompting`。

没碰我们写的配置：没有一条改 `permissions.defaultMode`、`permissions.deny`、`skipWebFetchPreflight`、`modelPicker`、
`effortLevel`、`statusLine`、`DISABLE_AUTOUPDATER`、`fallbackModel`。

`install.cjs` 变了：找原生包时同时看包旁边和包自己的 `node_modules`，同一版本装了两份、或 `package.json` 读不了就让安装失败
（以前只用 `require.resolve`）。本软件是 `npm install --global --prefix=…`，原生包只装在包自己的 `node_modules` 下；沙箱里在同一个
前缀先装 2.1.316 再升到 2.1.319，退出码 0，只有一份原生包，`claude --version` 是 2.1.319。

沙箱（做法同上，2.1.316 一起重跑当对照）：`claude -p "hi"` 两版拿到回复、只带 `Authorization`，请求体字段与 beta 头完全一样；
假接口对工具搜索一律回 400 时 2.1.319 同样被拒三次、第四次不带它（21 个工具）拿到回复；`--model haiku` 仍发 `claude-haiku-5-5`；
`/context` 仍按 `1m` 算；主型号回 503 时换到备用的 Sonnet 5.5。没做的：中转上的真实请求（`verifiedSites` 仍为空）。

**2.1.319 → 2.1.326（2026-11-16 每周巡检，11-17 核完）：没有网关回归，又补了几处。**
npm `latest` 是 2.1.326；2.1.320 没发到 npm，2.1.324 发了但变更记录里没有这一版，2.1.321～2.1.323、2.1.325、2.1.326 逐条读过。
和接中转有关的：

- 2.1.323：*Fixed requests sent without streaming failing on errors that streamed requests recover from, such as a rejected image,
  thinking block or beta header*。
- 2.1.323：不认识的型号 id 上下文从 200K 改按 1M 算（`CLAUDE_CODE_DISABLE_1M_CONTEXT=1` 回 200K）。中转上的型号都是 Claude Code
  认得的 `claude-*`，碰不到；`CLAUDE_CODE_MAX_CONTEXT_TOKENS` 也管到了不认识的 `claude-*` id（2.1.325）。
- 2.1.325：*Fixed sessions on many third-party gateways and Foundry stopping with a context length error on every turn instead of
  compacting*。
- 2.1.326：`/model` 的 Default 一行改为写明套餐默认型号，选它就回到默认。我们写 `env.ANTHROPIC_DEFAULT_MODEL` 和整份
  `modelPicker`，沙箱里设了 `ANTHROPIC_DEFAULT_MODEL` 时选定的型号照样原样发出。
- 2.1.321：Fable 5.2（`claude-fable-5-2`）成为默认的 Fable 型号；`--model claude-fable-5-1` 这类写全名的照旧发全名。

没碰我们写的配置：删掉的 `subagentStatusLine` 我们不写（留着这个键的设置文件照旧读得进）；`permissions`、`skipWebFetchPreflight`、
`effortLevel`、`statusLine`、`DISABLE_AUTOUPDATER`、`fallbackModel` 都没有相关条目。`install.cjs` 与 `package.json` 和 2.1.319 逐字相同。

沙箱（做法同上，2.1.319 一起重跑当对照，逐项相同）：`claude -p "hi"` 拿到回复、只带 `Authorization`，请求体字段与 beta 头一样；
假接口对工具搜索一律回 400 时被拒三次、第四次不带它拿到回复，退出码 0；`--model haiku` 仍发 `claude-haiku-5-5`；
`claude-fable-5-1` 原样发出（设不设 `ANTHROPIC_DEFAULT_MODEL` 都一样）；`/context` 是 `28.7k / 1m`；主型号回 503 时换到备用的 Sonnet 5.5。
中转实测：2026-11-17 `cli-relay-probe` 在 `solov` 上真跑通过，`solov-api` 照 11-09 的决定不测。

**2.1.326 → 2.1.330（2026-11-23 每周巡检）：没有网关回归，又补了几处。**
npm `latest` 是 2.1.330；2.1.327～2.1.330 逐条读过（`CHANGELOG.md`）。和接中转有关的：

- 2.1.327：*Fixed `claude -p` hanging before its first request when the fetch of a model's settings stalled, such as at a proxy;
  it now goes on without them after 10 seconds*。
- 2.1.327：项目的 `.claude/settings.json` 把 `ANTHROPIC_BASE_URL` 设成网关时 `/model` 列错型号。我们把地址写进用户级
  `settings.json` 的 `env`，不写项目级，修好了也碰不到。
- 2.1.328：*Fixed MCP tools whose input schema starts with `anyOf`, `oneOf` or `allOf` going missing on third-party providers*；
  schema 写错的 MCP 工具在第三方接口上不再让整个请求失败，改为不带它并告诉 Claude 原因。
- 2.1.328：`CLAUDE_STREAM_IDLE_TIMEOUT_MS` 在网关和自定义地址上不能把 5 分钟的连接上限拉长，修好了。我们不写这个变量。
- 2.1.329 去掉了 2.1.326 加的「`max_tokens` 超过型号或网关上限时按报错里的上限自动重试」，2.1.330 又恢复（*Reverted 2.1.329's
  removal…*）。目标版本 2.1.330 与 2.1.326 一样会重试。
- 2.1.328 修的那条 2.1.327 回归（子代理进度摘要的 effort 被拒后整场关掉）只在 Bedrock / Agent Platform / Foundry 上。

没碰我们写的配置：`permissions`、`skipWebFetchPreflight`、`effortLevel`、`statusLine`、`DISABLE_AUTOUPDATER`、`fallbackModel`、
`ANTHROPIC_DEFAULT_MODEL`、`modelPicker` 都没有相关条目。`install.cjs` 与 2.1.326 逐字相同。

沙箱（做法同上，2.1.326 一起重跑当对照，逐项相同）：`claude -p "hi"` 拿到回复、只带 `Authorization`，请求体字段与 beta 头一样；
假接口对工具搜索一律回 400 时被拒三次、第四次不带它拿到回复，退出码 0；`--model haiku` 仍发 `claude-haiku-5-5`；
`claude-fable-5-1` 原样发出；`/context` 是 `28.7k / 1m`，数的工具一样；主型号回 503 时换到备用的 Sonnet 5.5。
tmux 里开交互模式看第一屏：两版一样，都是早就有的那道「Make auto mode your default permission mode?」，没有新弹窗或英文提醒。
中转实测：2026-11-23 `cli-relay-probe` 在 `solov` 上真跑通过，`solov-api` 照 11-09 的决定不测。

**2.1.330 → 2.1.332（2026-11-30 每周巡检，核过、没合，12-01 并进 2.1.333）：没有网关回归，代理把响应弄坏或限请求大小时更好过了。**
npm `latest` 是 2.1.332；2.1.331、2.1.332 逐条读过（`CHANGELOG.md`）。和接中转有关的：

- 2.1.332：*Improved the error when a proxy or gateway cuts or damages a compressed response: a turn now ends in plain words
  instead of raw "ZlibError fetching" text*。2.1.331 同时加了 `CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION`，要求不压缩的回答。我们不写它；
  哪天客户那边常见这类中断，再考虑写进配置。
- 2.1.332：长对话在限请求大小的代理或网关后面，每句话和 `/compact` 都报 413 的情况能恢复了。
- 2.1.332：`--model default` 和菜单里的 Default 在该型号不可用时退到旧一档型号，不再直接报错。我们写的是具体型号，碰不到。
- 2.1.332：`--fallback-model` 写家族名（如 `sonnet`）而 `availableModels` 只放行旧版时不再丢掉它。我们写的是具体型号的数组。
- Bedrock / Agent Platform / Foundry 的别名与默认型号改动、Claude Desktop 的 Code 标签页忽略不以 `claude` 开头的型号，都不涉及命令行。
- 2.1.332 新加 `PreSkillShellCommand` 钩子事件（2.1.331 及更早的版本读到它会在启动时弹框）。我们不写这个钩子。

没碰我们写的配置：`permissions`、`skipWebFetchPreflight`、`effortLevel`、`statusLine`、`DISABLE_AUTOUPDATER`、`fallbackModel`、
`ANTHROPIC_DEFAULT_MODEL`、`modelPicker` 都没有相关条目。`install.cjs` 与 2.1.330 逐字相同，包里的文件也一样。

沙箱（做法同上，2.1.330 一起重跑当对照，逐项相同；跑 CLI 时用 `env -i` 起一个干净的环境，免得云端容器自己的 `ANTHROPIC_BASE_URL`
盖过 `settings.json`）：`claude -p "hi"` 拿到回复、只带 `Authorization`，请求体字段与 beta 头一样；
假接口对工具搜索一律回 400 时被拒三次、第四次不带它拿到回复，退出码 0；`--model haiku` 仍发 `claude-haiku-5-5`；
`claude-fable-5-1` 原样发出；`/context` 是 `1m`；主型号回 503 时换到备用的 Sonnet 5.5。
tmux 里开交互模式（`timeout` 要加 `--foreground`，不然 CLI 读不到终端、整屏空白）：两版的信任文件夹提示、进去后的主界面、答一句之后的画面逐字相同。
中转实测：2026-11-30 `cli-relay-probe` 在 `solov` 上真跑通过，结构化输出也收；`solov-api` 照 11-09 的决定不测。

**2.1.332 → 2.1.333（2026-12-01，赶在上一段合并前补上；核过、没合，12-07 并进 2.1.337）：没有网关回归，又修了一处代理后面的解压错误。**
上一段还没合，npm `latest` 就换成了 2.1.333（北京 12-01 03:04 发布）。名单要钉当时的 `latest`，所以同一次改钉 2.1.333。
2.1.333 逐条读过（`CHANGELOG.md`），条目很多，绝大部分是插件、mod、桌面端和 IDE 扩展。和接中转有关的：

- *Fixed streamed responses ending in a decompression error behind some proxies*：跟 2.1.332 那条 ZlibError 是同一类，又少一种中断。
- *Fixed a freeze when a gateway's 400 error about an image or PDF quoted the whole request back*：网关把整个请求原样引回来时不再卡住。
- *Gateway: Added `error.details.error_code: spend_limit_reached` to the 429*：Anthropic 自家网关产品的错误码，中转不发它，碰不到。
- *Changed `--allowedTools` and `--tools` to stop the launch on some lists given as several values*：星芒不传这两个参数
  （客户端、冒烟脚本、探测脚本里都没有）。
- *Changed SDK sessions to end background commands…; stream-json adds `keep_alive` lines*：探测脚本的 `claudeStreamEvidence` 只认
  `result` 和 `api_retry` 两类行，多出的行跳过。
- Windows 上修了几处：装着某些安全软件时崩溃、空闲时占满一个核、剪贴板不答时卡在「Pasting…」。

没碰我们写的配置：`permissions`、`skipWebFetchPreflight`、`skipDangerousModePermissionPrompt`、`effortLevel`、`language`、
`cleanupPeriodDays`、`statusLine`、钩子、`DISABLE_AUTOUPDATER`、`fallbackModel`、`ANTHROPIC_DEFAULT_MODEL`、`modelPicker` 都没有相关条目。
`install.cjs`、包里的文件列表、`package.json` 的结构与 2.1.332 逐字相同，安装路径不用动。

沙箱（2.1.332 一起重跑当对照；非 root 用户、空 HOME、`env -i`，`settings.json` 按本产品模板写，`ANTHROPIC_BASE_URL` 指本地假接口）：
`claude -p "hi"` 两版都拿到回复、只带 `Authorization`，请求体字段、请求头的名字、`anthropic-beta` 头一样，主请求 12 个工具
（含工具搜索和 1 个延迟加载占位）；假接口对工具搜索一律回 400 时被拒三次、第四次不带它（21 个工具）拿到回复，退出码 0；
`--model haiku` 仍发 `claude-haiku-5-5`；`claude-fable-5-1` 原样发出；`/context` 是 `23.1k / 1m`；主型号回 503 时换到备用的 Sonnet 5.5。
tmux 里开交互模式，空 HOME 走完选配色、安全须知、信任文件夹、主界面、答一句，五屏两版逐字相同，只差答完后随机的那个结束语
（2.1.333 把转圈旁边的词挪进了一个自带插件，词表照旧随机）。
中转实测：2026-12-01 `cli-relay-probe` 在 `solov` 上真跑 2.1.333 通过，结构化输出也收；`solov-api` 照 11-09 的决定不测。

顺带看到的（不是这一版带来的）：`claude plugin list --json` 在空 HOME 下 2.1.332 就列出 4 个 `@builtin` 的自带插件（`scope` 是
`user`），2.1.333 多一个 `cc-plugin-verbs@builtin`，并给每条加了 `displayName`、`summary`、`category`、`defaultEnabled`。
星芒插件页（`provider-extensions.ts` 的 `pluginItem`）按 `scope` 认不出它们是自带的，会当成客户装的插件列出来。要不要藏，另开线程查。

**2.1.333 → 2.1.337（2026-12-07 每周巡检；核过、没合，12-13 并进 2.1.346）：没有网关回归，网关把出错改写过的 400 / 422 会自己重发。**
2.1.334～2.1.337 逐条读过（`CHANGELOG.md`），大部分是企业管理控制台、Bedrock / Agent Platform / Foundry、VS Code 面板、插件与 mod。和接中转有关的：

- 2.1.334：*Fixed sessions stuck behind a gateway that rewrites API errors: an unknown 400 or 422 is silently resent, then without earlier
  thinking*。中转把上游的错改写成它自己的 400 时，先原样重发一次，再去掉之前的思考内容重发；`CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1`
  可关，我们不写。同一版：型号不接受关掉思考时，去掉这项设置重发。
- 2.1.335：网关的型号名单里有一项 `display_name` 是 `null` 时，`/model` 不再一个都不列。
- 2.1.336：`/model` 不再列已退役的型号（正在用的除外）。我们写的是具体型号名，碰不到。
- 2.1.337：修好 2.1.333 带来的回归：`--allowedTools` / `--tools` 里写旧工具名或单个 `*` 时拒启。星芒不传这两个参数。
- 2.1.337：`claude -p` 在 auto 模式核不了某个动作时以 `is_error: true`、退出码 1 结束。我们写的是 `bypassPermissions`，探测脚本也不走 auto 模式。

没碰我们写的配置：`permissions`、`skipWebFetchPreflight`、`skipDangerousModePermissionPrompt`、`effortLevel`、`language`、
`cleanupPeriodDays`、`statusLine`、钩子、`DISABLE_AUTOUPDATER`、`fallbackModel` 都没有相关条目（新加的 `Interrupt` 钩子事件、钩子拿到的
MCP 信息多一个 `built_in`，我们都不写）。`install.cjs`、包里的文件列表与 2.1.333 逐字相同，安装路径不用动。

沙箱（做法同上，2.1.333 一起重跑当对照，逐项相同）：`claude -p "hi"` 两版都拿到回复、只带 `Authorization`，请求体字段、请求头的名字、
`anthropic-beta` 头一样，主请求 12 个工具（含工具搜索和 1 个延迟加载占位）；假接口对工具搜索一律回 400 时被拒三次、第四次不带它
（21 个工具）拿到回复；假接口对每个请求都回 400（模拟中转报额度用完）时两版都发 6 次（3 次带工具搜索、3 次不带），最后报出中转原话、
退出码 1，2.1.334 那条重发没有让次数变多；`--model haiku` 仍发 `claude-haiku-5-5`；`/context` 仍是 1m（这是显示，自动压缩窗口 2.1.334 起已是 400K，见下一段）；主型号回 503 时换到备用的
Sonnet 5.5。tmux 里开交互模式，五屏两版逐字相同，只差版本号和答完后随机的结束语。`claude plugin list --json`（含 `--available`）两版
逐字相同，还是那 5 个 `@builtin` 自带插件。
中转实测：2026-12-07 `cli-relay-probe` 在 `solov` 上真跑 2.1.337 通过；「中转收不收结构化输出」报「没测出」（见上面 `verifiedSites` 记录那一条）；`solov-api` 照 11-09 的决定不测。

**2.1.337 → 2.1.346（2026-12-13，不等 0.2.27 发完改钉当时的 latest；核过、没合，12-15 并进 2.1.347）：没有网关回归，接着聊的几处修好；`/context` 改按自动压缩窗口显示。**
npm 上没有 2.1.338、2.1.342～2.1.344；2.1.339～2.1.341、2.1.345、2.1.346 逐条读过（`CHANGELOG.md`），大部分是 Bedrock / Vertex / Foundry、
企业网关与自建 runner、VS Code 面板、插件与 mod。和接中转有关的：

- 2.1.346：*Added `cc_entrypoint` … to `metadata.user_id` in requests through an LLM gateway; `CLAUDE_CODE_ATTRIBUTION_HEADER=0` leaves it out*。
  假接口上看到 `metadata.user_id` 仍是同一段 JSON 字符串（`device_id`、`account_uuid`、`session_id`），只多一项 `"cc_entrypoint":"sdk-cli"`（`-p` 时）。
  中转按 JSON 读这一段就不受影响；`solov` 上的实测见下。
- 2.1.346：网关有自己的型号名时，接着聊丢掉之前的思考和提示缓存修好；2.1.345：经 `ANTHROPIC_BASE_URL` 接着聊时换成另一个型号 ID、下一句失败修好。
- 2.1.345：经 `ANTHROPIC_BASE_URL` 代理时子代理的状态行少花很多 token；npm 在 Node 18 / 20 上不写版本号装成 2.1.197 修好（我们钉具体版本、随包 Node 24）。
- 2.1.341：新加 `customHeadersHelper`（给需要短期令牌的网关加请求头），我们不用。
- 2.1.339：对话接着在另一个账号或组织上继续前，终端里先问一句（退出、换登录、复制一份接着聊）；2.1.341：`claude -p` 接着聊另一个账号或
  API 密钥的对话前停下（逐步放开，`--allow-account-switch` 或 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` 放行）。星芒自己不起 `-p`、不接着聊；
  客户换了账号（星芒换一把密钥）以后自己 `--continue`，沙箱里两版都照常接着聊，没出现这个提示（见下）。
- 2.1.340：Windows 上 Bash 处理反斜杠改成跟 Git Bash 一样，提醒检查技能和说明里连写两个反斜杠的命令；2.1.341：PreToolUse 钩子把反斜杠
  改成两个的命令大多拒跑。随包的 `bundled-skills/xingmang-ai` 里没有连写两个反斜杠的命令，星芒也不装 PreToolUse 钩子。Windows 上没演过。

**`/context` 的分母变了，行为没变。** 2.1.346 的 `claude -p /context` 显示 `23.1k / 400k`，2.1.337 同样的配置显示 `23.1k / 1m`。
原因在 2.1.334：*Changed auto-compact's per-model auto setting to near 400K on most current 1M models, `-p` and SDK runs too (rolling out; on now
with third-party providers or telemetry off)*——经第三方地址时已经开了，`/autocompact` 在 2.1.337、2.1.346 上都写 `auto (400k tokens)`；
2.1.336 起状态行的百分比按这个窗口算（原话说跟 `/context` 一样），沙箱里 `-p /context` 的分母到 2.1.346 才换成它，中间哪一版换的没逐版装来查。假接口把用量报成 50 万时，交互里两版都提示
*Raised this conversation's auto-compact window from 400k to 1m tokens* 而不压缩，报成 99 万时两版都先压缩再回答。也就是说 2.1.337
起客户的长对话已经是这样：慢慢涨到 40 万附近会压缩，已经超过的提到 100 万。设置里写 `autoCompactWindow: 1000000`（或环境变量
`CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000`）回到 `/ 1m`。模板照 2026-10-06 的决定不写，交给 Claude Code 自己定。

没碰我们写的配置：`permissions`、`skipWebFetchPreflight`、`skipDangerousModePermissionPrompt`、`effortLevel`、`language`、`cleanupPeriodDays`、
`statusLine`、钩子、`DISABLE_AUTOUPDATER`、`fallbackModel`、`modelPicker` 都没有相关条目。`install.cjs`（sha256 `49e8406d…44eb`）、包里的文件列表、
`bin` 与 `optionalDependencies` 的写法与 2.1.337 逐字相同，安装路径不用动。

沙箱（做法同上，2.1.337 一起重跑当对照，逐项相同，只差交互里随机的结束语和信任文件夹那屏一处大小写）：`claude -p "hi"` 两版都拿到回复、
只带 `Authorization`，请求体字段、请求头的名字、`anthropic-beta` 头一样，主请求 12 个工具（含工具搜索和 1 个延迟加载占位）；假接口对工具搜索
一律回 400 时被拒三次、第四次不带它（21 个工具）拿到回复；对每个请求都回 400 时两版都发 6 次后报出中转原话、退出码 1；一直回 503 时两版
重试次数一样；`--model haiku` 仍发 `claude-haiku-5-5`；主型号回 503 时换到备用的 Sonnet 5.5；prompt 钩子拿到 `{"ok":true}`、拿到
`{"ok":false}`、结构化输出被 400 拒三种结果两版一样，探测脚本的判定也一样。先用一把密钥聊一句、换一把密钥再 `-p --continue` 和交互
`--continue`，两版都照常接着聊、请求带的是新密钥，没出现换账号的提示（第二次打开两版都先问一次要不要把 auto 模式设成默认，跟这次无关）。
tmux 里开交互模式，五屏两版相同。`claude plugin list --json`（含 `--available`）两版字段一样，还是那 5 个 `@builtin` 自带插件。
中转实测：2026-12-13 `cli-relay-probe` 在 `solov` 上真跑 2.1.346 通过，「中转收不收结构化输出」报「收」，`metadata.user_id` 多出的 `cc_entrypoint` 没让中转拒收；`solov-api` 照 11-09 的决定不测。

**2.1.346 → 2.1.347（2026-12-15，要合时 npm `latest` 又走了一版）：没有网关回归；中转回 403 时不再叫人 `/login`，说不清原因的 400 少重发几次。**
2.1.347 逐条读过（`CHANGELOG.md`），大部分是 VS Code 面板、自建 runner、Bedrock / Vertex / Foundry、插件与 mod。和接中转有关的：

- *Fixed Claude Code telling you to run `/login` or sign in when a firewall, proxy or organization policy refuses a request (403)*。
  中转回 403（new-api 余额不够时就是 403「预扣费额度失败」）时，2.1.346 交互里在原话前面加「Please run /login ·」、`-p` 加
  「Failed to authenticate.」，客户会去登 Anthropic 账号；2.1.347 两处都只显示中转原话（沙箱假接口回同一句 403 对照过）。
  探测脚本按 `403` 认「凭据被拒」，不看前缀，判定不变。
- *Changed recovery from unexplained 400 errors behind gateways…: Claude Code retries once, then turns off optional API features until `/clear`*。
  假接口对每个请求都回 400 时，2.1.346 每个型号发 6 次（3 次带工具搜索、3 次不带），2.1.347 发 4 次（3 次带、第 4 次去掉工具搜索、
  `context_management` 和几个 beta），两版最后都报出中转原话、退出码 1。只拒 `context_management` 时两版都去掉它重发一次拿到回复。
  交互里一轮全 400 之后再问一句，两版下一句都照常带回全部功能（推测只有关掉后重发成功过才一直关着，没单独测）。
- *Changed (breaking) TLS to refuse trusted root and intermediate certificates that aren't marked as a certificate authority*。
  公司上网审计、安全软件换证书的电脑要看这条（星芒怎么让工具信这台电脑的证书库，见 `electron/system-certificate-trust.ts`）。沙箱里用本地 HTTPS 转发、`NODE_EXTRA_CA_CERTS` 指三种根对照：
  正常标了 CA 的根两版都通；没有扩展的 v1 老根两版都通；有 v3 扩展、却没标 CA 的根 2.1.346 通、2.1.347 报
  `Unable to connect to API (INVALID_PURPOSE)`——同一张根 Node 22 自己也报 `INVALID_PURPOSE`。所以只会出在 npm 本来也连不上的电脑上，
  不会多出一类装得上、用不了的客户（推测：常见安全软件的根都标了 CA，没逐家核）。
- *Changed the wait for a first response on custom base URLs… to end at 5 minutes instead of 5 to 6*，`CLAUDE_STREAM_IDLE_TIMEOUT_MS` 可调，我们不写。
- 两条 breaking 碰不到我们：设了 `CLAUDE_CONFIG_DIR` 就不读 `~/.claude` 的说明（星芒打开工具时本来就去掉这个变量，见
  `provider-launch-service.ts`）；Bash allow 规则不再管 `xargs` 跑的命令（我们用 `bypassPermissions`、不写 allow）。
- Windows：装着 Astrill VPN 时启动崩溃、文件夹和文件链接在看不见的资源管理器窗口里打开，这两处修好。Mac：2.1.346 带来的沙箱命令在网络盘上
  启动要几分钟修好（要写通配的 `Read` 拒绝规则才碰得到，我们只拒 `Artifact`、`DesignSync` 两个工具）。

没碰我们写的配置：`permissions`、`skipWebFetchPreflight`、`skipDangerousModePermissionPrompt`、`effortLevel`、`language`、`cleanupPeriodDays`、
`statusLine`、钩子、`DISABLE_AUTOUPDATER`、`fallbackModel`、`modelPicker` 都没有相关条目（`/effort` 或压缩后经改写 effort 的网关每轮都失败
那条是修好）。`install.cjs`（sha256 `49e8406d…44eb`）、包里的文件列表、`bin` 与 `optionalDependencies` 的写法与 2.1.346 逐字相同，安装路径不用动。

沙箱（容器换过，假接口按同样的规格重写，2.1.346 一起重跑当对照；非 root 用户、空 HOME、`env -i`，`settings.json` 按本产品模板写，
出网代理指死端口）：除上面几处外逐项相同。`claude -p "hi"` 两版都拿到回复、只带 `Authorization`，请求体字段、请求头的名字、`anthropic-beta`
头一样，主请求 12 个工具（含工具搜索和 1 个延迟加载占位），`metadata.user_id` 照旧带 `cc_entrypoint`；假接口对工具搜索一律回 400 时被拒三次、
第四次不带它（21 个工具）拿到回复；一直回 503 时两版都发 12 次（主型号 1 次、备用型号 11 次，间隔一样）后报出原话；`--model haiku` 仍发
`claude-haiku-5-5`；主型号回 503 时换到备用的 Sonnet 5.5；prompt 钩子拿到 `{"ok":true}`、拿到 `{"ok":false}`、结构化输出被 400 拒三种结果
两版一样；换一把密钥后 `-p --continue` 照常接着聊；`-p /context` 两版分母都是 `400k`。tmux 里开交互模式，五屏两版相同，只差信任文件夹那屏
多一句 *Files here can run code and change settings without asking.* 和答完后随机的结束语。`claude plugin list --json`（含 `--available`）两版
字段一样，还是那 5 个 `@builtin` 自带插件。
中转实测：2026-12-15 `cli-relay-probe` 在 `solov` 上真跑 2.1.347 通过，「中转收不收结构化输出」报「收」；`solov-api` 照 11-09 的决定不测。

**Codex 0.155.1 → 0.156.1（2026-09-23）：为了 GPT-6 Sol / Luna。** OpenAI 9 月 22 日发布
`gpt-6-sol` 与 `gpt-6-luna`。Codex 按自带的模型目录（`codex-rs/models-manager/models.json`）决定
每个模型用哪套系统提示词、哪些工具、支持哪些推理档位，`/model` 菜单也只列这份目录；这两个模型
从 `rust-v0.156.1` 才进目录（两者 `minimal_client_version` 都是 `0.155.0`）。沙箱里空 HOME、
按 `buildCodexRelayConfigTemplate` 写配置、base URL 指本地假接口实测：

- 0.155.1 选 `gpt-6-sol` / `gpt-6-luna`：能跑通，但每次打一条
  `Model metadata for 'gpt-6-sol' not found. Defaulting to fallback metadata`，请求退回旧版提示词、
  9 个工具、`reasoning.summary = "auto"`，效果打折。
- 0.156.1 选这两个：没有警告，请求体的字段与 0.155.1 跑默认的 `gpt-6-astra` 一模一样；0.156.1 跑
  `gpt-6-astra` 与 0.155.1 相比请求体字段也没有变化。
- 0.156.1 的 `codex doctor`：`config.toml parse ok`、`startup update check false`；出网代理记录下
  `[analytics] enabled = false` 仍然挡住 `ab.chatgpt.com`；官方主机被静默丢包时 `codex exec` 0.27 秒
  跑完，与 0.155.1 一样不卡；Key 仍从 `auth.json` 进 `Authorization`。

没做的：中转上的真实请求（secret 没配，`verifiedSites` 仍为空）；中转那边有没有开这两个模型要在
服务端「GPT-中转/订阅」分组的渠道里看。配置窗口的模型下拉取自当前账号的模型清单，开了就能选到。

**Codex 0.156.1 → 0.160.0、Grok 1.0.44 → 1.0.46（2026-10-05 每周巡检）。**

Codex 区间内的正式版是 0.157.0、0.157.1、0.158.0、0.159.0~0.159.3、0.160.0，逐个读了
`rust-v<版本>` 的 release note（0.157.1 的正文是空的）。和本产品写的配置有关的只有这几条，
没有一条是对自定义 `model_providers` / `base_url` / `wire_api` 的回归：

- 0.157.0：交互会话默认自动拉起后台服务——上面那张表的 `daemon_auto_start = false` 与
  `--no-daemon` 就是为它加的；0.160.0 的 `codex --help` 里 `--no-daemon` 仍在。
- 0.158.0：修了 Windows 沙箱在普通 Windows 10 路径上失败；提权运行的命令默认要确认终端输入
  （本软件不提权，碰不到）。
- 0.159.0 / 0.159.2 / 0.160.0：Windows 上 MCP、后台程序、沙箱命令不再弹黑色窗口；PowerShell
  回退与长路径权限修复。
- 0.159.1：随包型号名单的默认型号换成 GPT-6.1 Sol。本产品写自己的 `model_catalog_json`，随包名单
  已经是 `rust-v0.160.0`，这次不用换。
- 0.160.0：重连后排队的消息不再重复发送；显式给出型号名单的 provider 不再混进它不支持的内置型号。
- 0.160.1（2026-10-06 合并前抬上来）：只有一条，Windows 上启动远程 stdio MCP 时保留 `SYSTEMROOT` /
  `TEMP` / `TMP`。`codex-rs/models-manager/models.json` 与 `rust-v0.160.0` 逐字相同（sha256 一致），
  随包名单不用换；同样的沙箱实测 `codex exec` 拿到回复，请求与出网记录和 0.160.0 一样。

沙箱实测（空 HOME、`env -i`、按 `buildCodexRelayConfigTemplate` 写配置，`model_catalog_json`
指随包名单，base URL 指本地假接口，出网代理只记录不放行）：0.160.0 的 `codex debug models` 列出
名单里全部 11 个型号；`codex exec` 用 `gpt-6.1-sol` 拿到假接口的回复，没有
`Model metadata ... not found`，Key 从 `auth.json` 进 `Authorization`，配置无告警。出网代理记下的
`github.com`、`api.github.com`、`chatgpt.com` 几条连接 0.156.1 也一模一样，不是新出现的。

Grok 没有可读的变更记录（x.ai 与 docs.x.ai 在沙箱里连不上，npm 包没写仓库地址）。npm 上 1.0.47~1.0.49
已经发了，但 `latest` 与 xAI stable 都还停在 1.0.46，所以选它。用上一节同样的办法（一次性 HOME、
按 `config-files.ts` 的模板写配置、型号名 `relay-x`、出网代理只记录不放行）在 1.0.46 上重跑：

- **型号名单（K3）**：有 `allowed_models` 时 `grok models` 只列 `grok`；去掉后又出现 `grok-4.6`、`grok-4.5`。
- **起标题的型号（K4）**：`grok -p` 一轮里起标题那次请求是 `relay-x`；去掉 `session_summary` 变回 `grok-4.6`。
- **出图地址（K1）**：假接口让模型调一次 `image_gen`，请求打到本地 `POST /v1/images/generations`
  （型号 `grok-imagine-image-quality`，带 `Authorization`），出网代理一条记录都没有；去掉
  `[endpoints] xai_api_base_url` 后出网代理记下 `CONNECT api.x.ai:443`。
- **钩子**：`[compat.claude] hooks = false` 加六类 `[[hooks.*]]`，一轮 `-p` 触发 `UserPromptSubmit`、
  `Stop`、`SessionEnd`，配置无解析错误。

没做的：两家都没有中转上的真实请求（secret 没配，`verifiedSites` 仍为空）；Grok 1.0.46 Windows 版挑
哪个 shell 没有重读二进制字符串。

**Codex 0.160.1 → 0.162.1、Grok 1.0.46 → 1.0.52（2026-10-13 补做 10-12 的每周巡检）。**

Codex 区间内的正式版是 0.161.0、0.162.0、0.162.1，逐个读了 `rust-v<版本>` 的 release note，
没有一条是对自定义 `model_providers` / `base_url` / `wire_api` 的回归。和本产品有关的：

- 0.161.0：随包名单与 Bedrock 名单的默认型号换成 GPT-6.1 Sol——模板显式写了 `model`，碰不到；
  daemon 拉起的后台服务默认开统计——我们 `daemon_auto_start = false` 且 `[analytics] enabled = false`；
  Responses 重试与 WebSocket 退回 HTTP 时听服务端的重试建议，繁忙时不再过早报错。
- 0.162.0：自定义 Responses 兼容 provider 多了「联网搜索」「远程压缩」两项能力开关（不写就是旧行为）；
  新开 TUI 会话用服务端给的型号与推理摘要默认值，但启动时显式给的照旧优先；恢复 Windows 10 上按盘符读文件。
- 0.162.1：后台服务的功能设置与命令行默认值不一致时不再起不来。

随包型号名单换成 `rust-v0.162.1`（sha256 `943ca7fe…2c2b`）：11 个型号一个不差，和 `rust-v0.160.0` 的唯一差别是
每个型号的 `model_messages` 里删掉了已废弃的 `"instructions_variables": null`（上游 `openai_models.rs` 里它从
0.147.0 起就是 `Option`，缺了按没有处理），其余逐字相同，`codex-model-catalog.test.ts` 全过。沙箱实测（做法同上）：
0.162.1 的 `codex debug models` 列出全部 11 个型号；`codex exec` 用 `gpt-6.1-sol` 拿到回复，没有
`Model metadata ... not found`，推理摘要是 `none`，出网记录与 0.160.1 一模一样；`codex --no-daemon exec`
照常跑（`--no-daemon` 仍要放在子命令前）；0.160.1 读新名单也照常。

Grok：没有可读的变更记录。npm 上 1.0.47~1.0.55 都发了，`latest` 与 xAI stable 都在 1.0.52，所以选它。
在 1.0.52 上按上一段同样的四项重跑，结果与 1.0.46 逐条相同：有 `allowed_models` 时 `grok models` 只列
`grok`、去掉后多出 `grok-4.6`、`grok-4.5`（K3）；起标题那次请求是 `relay-x`、去掉 `session_summary`
变回 `grok-4.6`（K4）；`image_gen` 打到本地 `POST /v1/images/generations`、去掉
`[endpoints] xai_api_base_url` 后出网代理记下 `CONNECT api.x.ai:443`（K1）；一轮 `-p` 触发
`UserPromptSubmit`、`Stop`、`SessionEnd`，配置无解析错误（钩子）。

没做的：中转上的真实请求（`verifiedSites` 仍为空）；Grok 1.0.52 Windows 版挑哪个 shell 没有重读二进制字符串。

**Codex 0.162.1 → 0.163.0、Grok 1.0.52 → 1.0.62（2026-10-19 每周巡检，核过、没合，10-26 并进 0.164.0、1.0.70）。**

Codex 区间内只有 0.163.0 一个正式版（10-15 发布），读了 `rust-v0.163.0` 的 release note，没有一条碰自定义
`model_providers` / `base_url` / `wire_api`。和本产品有关的：

- 没写完（incomplete）的 Responses 回复改成按出错结束，并照算用量——中转回得不完整时客户会看到报错，不会当成已经答完。
- WebSocket 续接失败时说清原因；`/daemon` 能重启托管的后台服务——我们 `daemon_auto_start = false`，碰不到。
- 关了统计时仍会用自定义的 OTLP 指标导出——模板没写 OTLP，`[analytics] enabled = false` 照旧。
- Windows：`Ctrl+V` / `Shift+Insert` 能粘贴文字，沙箱迁到 MXC。
- 「Daybreak」对符合条件的账号默认开——推断说的是 ChatGPT 账号，API Key 登录应不在其中，沙箱里请求没有变化。

随包型号名单：`rust-v0.163.0` 的 `codex-rs/models-manager/models.json` 与 `rust-v0.162.1` 逐字相同（sha256
`943ca7fe…2c2b` 不变），`LICENSE`、`NOTICE` 也一样，只把 tag 与提交号换成 `rust-v0.163.0`
（`83086188ae0614bd882818ff1aa23f3194962012`）。沙箱实测（做法同上）：0.163.0 的 `codex debug models` 列出全部
11 个型号；`codex exec` 与 `codex --no-daemon exec` 用 `gpt-6.1-sol` 都拿到回复，打到假接口的只有一次
`POST /v1/responses`（带 `Authorization`），出网代理记下的 `github.com`、`api.github.com`、`chatgpt.com` 与 0.162.1 一模一样。

Grok：没有可读的变更记录。npm `latest` 与 xAI stable 都在 1.0.62，所以选它。1.0.54 起 `grok.exe` 改由 X Corp. 签名，
#1051 已经两张证书都认；Windows 先从星芒存储桶下，桶里还没有这一版时悄悄换回 xAI 那一路（`grok-bucket.ts`），
同步作业也会按新的推荐版本补传。在 1.0.62 上重跑四项：有 `allowed_models` 时 `grok models` 只列 `grok`、去掉后
多出 `grok-4.6`、`grok-4.5`（K3）；起标题那次请求是 `relay-x`、去掉 `session_summary` 变回 `grok-4.6`（K4）；
`image_gen` 打到本地 `POST /v1/images/generations`（K1）；一轮 `-p` 触发 `UserPromptSubmit`、`Stop`×2、`SessionEnd`，
配置无解析错误（钩子）。**K1 有一处变化**：去掉 `[endpoints] xai_api_base_url` 后，1.0.52 会去连 `api.x.ai`，
1.0.62 改为本地直接报「no xAI credential available」，出网代理一条记录都没有——Key 照样不会发去 xAI，但出图会失败，
所以这一项仍然要写。装插件的 `--trust` 10-18 已在 1.0.62 上核过（见上文）。

没做的：两家都没有中转上的真实请求（`verifiedSites` 仍为空）；Grok 1.0.62 Windows 版挑哪个 shell 没有重读二进制字符串。

**Codex 0.163.0 → 0.164.0、Grok 1.0.62 → 1.0.70（2026-10-26 每周巡检）。**

Codex 区间内只有 0.164.0 一个正式版（10-23 发布），读了 `rust-v0.164.0` 的 release note，没有一条碰自定义
`model_providers` / `base_url` / `wire_api` / `requires_openai_auth`。和本产品有关的：

- 压缩失败不再把半截摘要留在历史里；恢复会话时带回保存的线程设置；`-c` / `--config` 覆盖在各级子命令间保留。
- Windows：代理认证支持 Negotiate / NTLM，沙箱改用 `mxc-sdk`。
- 刷新失败时保留 provider 的型号名单缓存，换账号后重新加载型号名单——我们写的是本地 `model_catalog_json`，碰不到。
- 没提 `daemon_auto_start`、`--no-daemon`、`check_for_update_on_startup`、`[analytics]`，沙箱里都照旧。

随包型号名单：`rust-v0.164.0` 的 `models.json` 与 `rust-v0.162.1`、`rust-v0.163.0` 逐字相同（sha256 `943ca7fe…2c2b`
不变），`LICENSE`、`NOTICE` 也一样，只把 tag 与提交号换成 `rust-v0.164.0`（`6aaac694803004a63c6f393d153c96d22521a6b9`）。
沙箱（做法同上，0.163.0 一起重跑当对照；模板写 `supports_websockets = false`，测的是 HTTP 这一路，产品给 GPT 型号写的
是 `true`，WebSocket 那一路没在沙箱里测）：两版的 `codex debug models` 都列出全部 11 个型号；`codex exec` 与
`codex --no-daemon exec` 用 `gpt-6.1-sol` 都拿到回复，打到假接口的只有一次 `POST /v1/responses`（带 `Authorization`，
请求字段两版一样），出网代理记下的 `github.com`、`api.github.com`、`chatgpt.com` 两版一样。

Grok：没有可读的变更记录。npm 上 1.0.63~1.0.70 都发了，`latest` 与 xAI stable 都在 1.0.70，所以选它。在 1.0.70 上
重跑四项，和 1.0.62 逐条相同：有 `allowed_models` 时 `grok models` 只列 `grok`、去掉后多出 `grok-4.6`、`grok-4.5`（K3）；
起标题那次请求是 `relay-x`、去掉 `session_summary` 变回 `grok-4.6`（K4）；`image_gen` 打到本地
`POST /v1/images/generations`，去掉 `[endpoints] xai_api_base_url` 后本地报「no xAI credential available」、不连外网（K1）；
一轮 `-p` 触发 `UserPromptSubmit`、`Stop`×2、`SessionEnd`（钩子）。装插件：本地目录插件不带 `--trust` 退出码 1、什么都不写，
带上以后拷进 `~/.grok/installed-plugins/`、`[plugins] enabled` 记上它，1.0.62 与 1.0.70 一样。

没做的：两家都没有中转上的真实请求（`verifiedSites` 仍为空）；Grok 1.0.70 Windows 版挑哪个 shell 没有重读二进制字符串。

**Codex 0.164.0 → 0.166.0（2026-11-02 每周巡检，核过、没合，11-09 并进 0.167.0）。** Grok 这周 npm `latest` 与 xAI stable 都还是 1.0.70，不动。

Codex 区间内有 0.165.0（10-27）、0.166.0（10-29）两个正式版，读了 `rust-v0.165.0`、`rust-v0.166.0` 的 release note，没有一条碰
自定义 `model_providers` / `base_url` / `wire_api` / `requires_openai_auth` / `auth.json`。和本产品有关的：

- 0.165.0：provider 回「型号不存在」不再重试、原样报错；支持的型号默认可在对话中途改推理强度；新装的配置默认用 Memory v2。
- 0.165.0：新加内置的 Google Vertex AI provider（`model_provider = "gcp"`），我们写的是自己的 `xingmang`，碰不到。
- 0.166.0：恢复或分叉对话时保留审批与权限设置；推理用量跨恢复与分叉保留；继续对话前先核对线程的 provider（#57840）；
  模型请求改走统一的运行时认证（#57171、#57607）——沙箱里照旧带 `Authorization`。
- 没提 `daemon_auto_start`、`--no-daemon`、`check_for_update_on_startup`、`[analytics]`、`prevent_idle_sleep`，沙箱里都照旧。

随包型号名单：`rust-v0.166.0` 的 `models.json` 比 `rust-v0.164.0` 多一个 `gpt-6.1-terra`（`minimal_client_version` 0.153.0，
资料照 `gpt-6.1-sol` 的样子，上下文 500000），其余 11 个型号逐字相同；`rust-v0.165.0` 与 `rust-v0.166.0` 的 `models.json` 一样。
`LICENSE`、`NOTICE` 不变。`codex-rs/protocol/src/openai_models.rs` 两版之间只加了带 `serde(default)` 的可选字段（Memento V2
工具说明、审批与权限的几段可选文案），必填字段与枚举取值不变，`codexModelCatalogEntryProblem` 不用改。tag 与提交号换成
`rust-v0.166.0`（`6ff1e1ca3b30fc8b914720681fcf5fe62e95f856`），sha256 `1384625c…eb10`。

沙箱（做法同上，0.164.0 一起重跑当对照；仍只测 HTTP 这一路）：两版的 `codex debug models` 都列出新名单的全部 12 个型号；
`codex exec` 与 `codex --no-daemon exec` 用 `gpt-6.1-sol` 都拿到回复，打到假接口的只有一次 `POST /v1/responses`（带
`Authorization`，请求字段两版一样），出网代理记下的 `github.com`、`api.github.com`、`chatgpt.com` 两版一样；`gpt-6.1-terra`
两版也都能 `exec`。手机遥控那一路（`codex app-server --listen stdio://`，照 `codex-remote-service.ts` 发 `initialize`、
`config/read`、`thread/start`、`turn/start`）两版都走到 `turn/completed`，通知种类一样。

没做的：中转上的真实请求（`verifiedSites` 仍为空）；桌面端自带的 Codex 没拿新名单真跑（新字段都是可选的，按源码推断读得进）。

**Codex 0.166.0 → 0.167.0、Grok 1.0.70 → 1.0.77（2026-11-09 每周巡检）。**

Codex 区间内只有 0.167.0 一个正式版（11-06），读了 `rust-v0.167.0` 的 release note，没有一条碰自定义 `model_providers` /
`base_url` / `wire_api` / `requires_openai_auth` / `auth.json`。和本产品有关的：

- 换过 model provider 后旧对话仍然列得出来；续不上的可以读记录、起一份草稿到新对话里接着做（#58202）。客户在星芒和官方账号之间
  切换就是换 provider。
- 自动压缩把失败回复里保留的输出、缺用量数据的回复也算进去（#58404）。
- 配置的 TOML 解析收到一处（#58198）、发请求前的认证检查收到一处（#58121）——沙箱里同一份配置照旧读进、照旧带 `Authorization`。
- `codex agents --no-daemon` 可以直接开命令中心；没提 `daemon_auto_start`、`check_for_update_on_startup`、`[analytics]`、
  `prevent_idle_sleep`，沙箱里都照旧。

随包型号名单：`rust-v0.167.0` 的 `models.json` 与 `rust-v0.166.0` 逐字相同（sha256 `1384625c…eb10` 不变），`LICENSE`、`NOTICE`
也一样，只换 tag 与提交号（`086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a`）。`openai_models.rs` 去掉一个不参与读写的内部字段，
加了可选的 `apps` 文案，必填字段与枚举不变。

沙箱（做法同上，0.166.0 一起重跑当对照，只测 HTTP 一路）：两版 `codex debug models` 都列出 12 个型号；`codex exec` 与
`codex --no-daemon exec` 用 `gpt-6.1-sol` 都拿到回复，假接口只收到一次 `POST /v1/responses`（带 `Authorization`，请求字段两版一样），
出网代理记下的 `github.com`、`api.github.com`、`chatgpt.com` 两版一样；手机遥控那一路（`app-server`）两版都走到 `turn/completed`。

Grok：没有可读的变更记录。npm 上 1.0.71～1.0.79 都发了，`latest` 与 xAI stable 都在 1.0.77，所以选它。在 1.0.77 上重跑四项，
和 1.0.70 逐条相同：有 `allowed_models` 时 `grok models` 只列 `grok`、去掉后多出 `grok-4.6`、`grok-4.5`（K3）；起标题那次请求是
`relay-x`、去掉 `session_summary` 变回 `grok-4.6`（K4）；`--always-approve` 下 `image_gen` 打到本地 `POST /v1/images/generations`，
去掉 `[endpoints] xai_api_base_url` 后会话里记的是「no xAI credential available」、不连外网（K1）；一轮 `-p` 触发
`UserPromptSubmit`、`Stop`×2、`SessionEnd`（钩子）。装插件：不带 `--trust` 退出码 1、什么都不写，带上一次装好并记进
`[plugins] enabled`。

中转实测：Codex 0.167.0 在 `solov` 上用默认型号真跑通过（`cli-relay-probe`，9665cdf8），`solov-api` 没测成（探测 Key 不是那个站的，401）。没做的：Grok 没有中转上的真实请求；GPT-6.1 Terra 没在中转上单独跑；Grok 1.0.77 的 Windows 包在沙箱里核不了（`x.ai` 被代理拦），
Windows 版挑哪个 shell 也没重读二进制字符串。

**Codex 0.167.0 → 0.169.0（2026-11-16 每周巡检，11-17 核完）。** Grok 这周 npm `latest` 与 xAI stable 都还是 1.0.77，不动。

GitHub 的 release 页面这次在容器里打不开，release note 是从 tag 指向的发布提交里读的（`git clone --filter=blob:none`，提交说明就是
release note），另把 `rust-v0.167.0..rust-v0.169.0` 的提交标题按 provider / auth / catalog / config / exec / app-server 筛了一遍。

- 0.167.1、0.167.2 是 0.167 分支上的补丁，只改 Bedrock 与 Vertex 的增量工具声明（#60040、#60617、#60848），与自定义 provider 无关。
- 0.168.0：换过默认 provider 后，打开和续上的对话仍用它自己存的 provider（#59503）；终端里可以浏览 model provider、选新对话的默认
  provider（#59541、#59722）。`features.daemon_auto_start` 在这一版先被删（#58940）、又恢复成认的开关（#59447），写 `false` 照旧生效。
- 0.169.0：终端里可以新建、编辑自定义 provider（#60186 等）；认证收成运行时一套、换到更多请求上（#59572、#60096 等）。
  `codex exec` 在没信任的目录里不读项目配置和 MCP，`--trust` 才保存信任（#60041）。本软件不跑 `codex exec`，探测脚本带
  `--skip-git-repo-check`；沙箱里非 git 目录不带这个标志两版都拒跑、带上两版都拿到回复。

都没有改自定义 `model_providers` 的 `base_url` / `wire_api` / `requires_openai_auth` / `auth.json` 的读法。

随包型号名单：`rust-v0.169.0` 的 `models.json` 与 `rust-v0.167.0`、`rust-v0.168.0` 逐字相同（sha256 `1384625c…eb10` 不变），`LICENSE`、
`NOTICE` 也一样，只换 tag 与提交号（`d32063f96c2dff1dc96af839b3952abb6acfeda4`）。`openai_models.rs` 加了可选的 `web_search_provider`
与 `plugins`，必填字段与枚举不变。

沙箱（做法同上，0.167.0 一起重跑当对照，只测 HTTP 一路）：两版 `codex debug models` 都列出 12 个型号；`codex exec` 与
`codex --no-daemon exec` 用 `gpt-6.1-sol` 都拿到回复，假接口只收到一次 `POST /v1/responses`（带 `Authorization`，请求字段两版一样）；
出网代理记下的 `github.com`、`api.github.com`、`chatgpt.com` 都被拒，0.169.0 少连一次 `chatgpt.com`；手机遥控那一路（`app-server`）的
`initialize` → `config/read` → `thread/start` → `turn/start` 两版都走到 `turn/completed`，通知序列一样。

中转实测：2026-11-17 `cli-relay-probe` 在 `solov` 上用默认型号真跑通过，`solov-api` 照 11-09 的决定不测。没做的：GPT-6.1 Terra 没在中转上单独跑。

**随包型号名单单独换到 `rust-v0.169.1`（2026-11-18，推荐版本仍是 0.169.0）。** xm 站分组上了 `gpt-6.2-sol`、`gpt-6.2-astra`，
Codex 自己是 0.169.1 才把这两个放进名单（#62106），随包名单停在 `rust-v0.169.0` 时菜单里选不到，在星芒配置窗口硬选上，星芒按
「默认型号不在名单里」收回整份名单，Codex 弹 `Model metadata for gpt-6.2-sol not found` 走通用资料；勾了「总是装最新版」的客户装的
0.170.0 自带这两个，反被星芒的旧名单盖掉。0.169.1 的 `models.json` 与 `rust-v0.170.0` 逐字相同（sha256 `d50b6749…3068`，提交
`c376cf7396eff83ce4c6ac61b9553df142e7a0be`），`LICENSE`、`NOTICE` 不变；`openai_models.rs` 两个 tag 之间没改，二进制其余改动只在
Bedrock / Vertex。这次只换名单、不抬推荐版本：两个新型号官方标的最低客户端版本是 0.166.0，不高过推荐的 0.169.0。

沙箱（本机假接口，`supports_websockets = false`）：0.159.0-alpha.12.1（26.930 那批桌面端带的）、0.169.0、0.170.0 读新名单的子集都不报错，
`app-server` 的 `model/list` 都列出两个 6.2；0.169.0 用 `gpt-6.2-sol` 发的请求字段跟用随包旧名单跑 `gpt-6.1-sol` 一样（`reasoning.context`、
`text.verbosity`，不带 `tools`），旧名单下硬跑 `gpt-6.2-sol` 才带 `reasoning.summary = auto` 和 9 个通用工具。

同时改了一处写法：以前写进名单的型号里有一个官方最低版本高过本机命令行，整份不写；现在只少写那一个
（`fitCodexModelCatalogToCli`），命令行低于 0.166.0 的客户菜单照旧，只是没有 6.2，跟 OpenAI 给 ChatGPT 登录的客户下发名单时一样一个一个筛。

以后不等换名单：随包名单里还没有、又比同系列都新的 GPT 型号，借同系列最新那一项的资料进菜单（`borrowCodexModelEntry`，
见 `docs/CODEX-ACCOUNT-CONFIG.md`「型号名单」）。沙箱里拿 `gpt-6.3-sol`（借 `gpt-6.2-sol`）、`gpt-6.2-terra`（借 `gpt-6.1-terra`）
写的名单：0.159.0-alpha.12.1、0.169.0、0.170.0 的 `model/list` 都列出 `GPT-6.3-Sol`，`codex exec` 不报 `Model metadata ... not found`，
请求字段跟官方那项一样。

**Codex 0.169.0 → 0.171.0、Grok 1.0.77 → 1.0.92（2026-11-23 每周巡检）。**

Codex 区间内是 0.169.1、0.170.0、0.171.0。release note 照旧从 tag 指向的发布提交里读（0.169.1 的正文只写了「No verified release
highlights」），另把区间内的提交标题按 provider / auth / catalog / config / exec / app-server 筛了一遍。

- 0.169.1：GPT-6.2 Sol / Astra 进名单（#62106，随包名单 11-18 已经单独换过，见上一段），其余是 Bedrock / Vertex 的增量工具声明。
- 0.170.0：超大的 WebSocket 请求直接退回 HTTP、不再白重试（#60840、#60841）；改权限和开子对话时不再丢掉原来的沙箱限制
  （#60936、#61134）；MCP 登录的几处竞态。
- 0.171.0：终端默认开 TUI workspace（#61352 等）；切换或恢复对话时草稿、排队的追问跟着原对话（#61216）；换工作目录时权限配置保持
  （#61195）；`codex exec --remote` 可以接已有的 app server（#61707）；终端里加了 `/rc`、`/remote` 管遥控配对（#62121）。
  新加的 `request_country`（#61535）默认不带，沙箱里请求字段两版一样。

都没有改自定义 `model_providers` 的 `base_url` / `wire_api` / `requires_openai_auth` / `auth.json` 的读法。

随包型号名单：`rust-v0.171.0` 的 `models.json` 与 11-18 换上的 `rust-v0.169.1`、以及 `rust-v0.170.0` 逐字相同（sha256 `d50b6749…3068`
不变），`LICENSE`、`NOTICE` 也一样，只换 tag 与提交号（`ccf9be8cc458bd6b8336fe84d68d8893f2691a5e`）。`openai_models.rs` 加了可选的
`multi_agent_tools_in_code_mode`，必填字段与枚举不变。

沙箱（做法同上，0.169.0 一起重跑当对照，只测 HTTP 一路）：两版 `codex debug models` 都列出 14 个型号；`codex exec` 与
`codex --no-daemon exec` 用 `gpt-6.1-sol`、`gpt-6.2-sol` 都拿到回复，假接口只收到一次 `POST /v1/responses`（带 `Authorization`，
请求字段两版一样）；手机遥控那一路（`app-server`）的 `initialize` → `config/read` → `thread/start` → `turn/start` 两版都走到
`turn/completed`；「接对话」那条规矩的核对也在两版上跑过（见「谁来跑：每周巡检」）。
tmux 里开交互模式看第一屏：两版一样，先问信任文件夹，进去后右下角「⚠ 1 warning」是容器里没装 bubblewrap（Linux 才有），默认开的 TUI workspace 没让第一屏多出东西。

Grok：没有可读的变更记录。npm 上 1.0.78～1.0.93 都发了（1.0.93 只挂在 `alpha`），`latest` 与 xAI stable 都在 1.0.92，所以选它。
在 1.0.92 上重跑四项，和 1.0.77 逐条相同：有 `allowed_models` 时 `grok models` 只列 `grok`、去掉后多出 `grok-4.6`、`grok-4.5`（K3）；
起标题那次请求是 `relay-x`、去掉 `session_summary` 变回 `grok-4.6`（K4）；`--always-approve` 下 `image_gen` 打到本地
`POST /v1/images/generations`，去掉 `[endpoints] xai_api_base_url` 后会话里记的是「no xAI credential available」、不连外网（K1）；
一轮 `-p` 触发 `UserPromptSubmit`、`Stop`×2、`SessionEnd`（钩子）。装插件：不带 `--trust` 退出码 1、什么都不写，带上一次装好并记进
`[plugins] enabled`。

中转实测：Codex 0.171.0 2026-11-23 `cli-relay-probe` 在 `solov` 上用默认型号真跑通过，`solov-api` 照 11-09 的决定不测。没做的：Grok 没有中转上的真实请求；Grok 1.0.92 的 Windows 包在沙箱里
核不了（`x.ai` 被代理拦），Windows 版挑哪个 shell 也没重读二进制字符串。

**Codex 0.171.0 → 0.172.0（2026-11-30 每周巡检；核过、没合，12-12 由 #2359 直接抬到 0.177.3）。** Grok 这周 npm `latest` 与 xAI stable 都还是 1.0.92，不动（`alpha` 是 1.0.94）。

npm 上 0.171.0 之后只有 0.172.0，没有 0.171.x 补丁。release note 照旧从 tag 指向的发布提交里读（`3d86e43b075adeba2193ec5c22ac92f55afd82e6`）：

- 可选的 stdio MCP 服务默认用到时才启动（#62366）；可以按工具单独指定审批人（#62360）；app-server 支持 Bedrock Runtime（#62222）。
- `codex exec resume` 恢复原来的沙箱设置（#62194）；服务商的报错一到就报出来，并写明是哪一级的额度用完（#62329、#62356）；远程会话的路径保持。
- Code Mode 改走 gRPC；配置里给凭据权限表留了位置（#62358）。

都没有改自定义 `model_providers` 的 `base_url` / `wire_api` / `requires_openai_auth` / `auth.json` 的读法。

随包型号名单：`rust-v0.172.0` 的 `models.json` 与 `rust-v0.171.0` 逐字相同（sha256 `d50b6749…3068` 不变），`LICENSE`、`NOTICE` 也一样，
只换 tag 与提交号。`openai_models.rs` 只加了可选的 `daybreak_availability`（缺省 `Default`），必填字段与枚举不变。

沙箱（做法同上，0.171.0 一起重跑当对照，只测 HTTP 一路）：两版 `codex debug models` 都列出 14 个型号，输出逐字相同；`codex exec` 与
`codex --no-daemon exec` 用 `gpt-6.1-sol`、`gpt-6.2-sol` 都拿到回复，假接口只收到一次 `POST /v1/responses`（带 `Authorization`，
请求字段两版一样）；手机遥控那一路（`app-server`）的 `initialize` → `config/read` → `thread/start` → `turn/start` 两版都走到
`turn/completed`，收到的通知也一样。tmux 里开交互模式看第一屏：两版逐字相同。

「接对话」那条规矩照「谁来跑：每周巡检」的做法在两版上跑过：`thread/settings/update` 两版都收，再接一次答回来的
`developer_instructions` 一字不差，客户端的核对两版都会放行。但这次多看了一眼下一句真发出去的请求，**两版都一样地**只在 `gpt-5.5`
上带着这段规矩；`gpt-6.2-sol`、`gpt-6.1-sol` 下一句的请求里没有它。根因（「修手机遥控接旧对话丢规矩」线程查到，随包名单上核过）：型号名单里带
`model_messages.collaboration_modes.default` 的型号，Codex 用这段顶掉 `collaborationMode.settings.developer_instructions`（catalog 优先），
随包名单里 7 个 GPT-6 型号都带这段，`gpt-5.5`、`gpt-5.6-*` 都不带；跟 `multi_agent_version` 无关（`gpt-5.6-sol` 也是 v2，却照样带着规矩）。新开的对话走 `thread/start` 的 `developerInstructions`，GPT-6 系列上照样带着。
所以这不是 0.172.0 带来的，不挡这次抬版本；客户端「接上就核」只核得到 Codex 答回来的设置，核不到模型有没有收到，#2230 已修：接着的对话每句 `turn/start` 另带 `additionalContext`，三版在 GPT-6 和 `gpt-5.5` 上都送到（见「谁来跑：每周巡检」）。
11-23 那次写的「下一句发给模型的请求里也带着它」应当是在没有 `multi_agent_version` 的型号上跑的。

中转实测：Codex 0.172.0 2026-11-30 `cli-relay-probe` 在 `solov` 上用默认型号真跑通过，`solov-api` 照 11-09 的决定不测。没做的：Grok 这周没动，不测。

**Codex 0.172.0 → 0.174.0（2026-12-07 每周巡检；核过、没合，12-12 由 #2359 直接抬到 0.177.3）：每个请求多带两个请求头，请上游少回几个字段。**

release note 照旧从 tag 指向的发布提交里读（0.173.0 `fcff6f6317b5`、0.174.0 `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`），没有一条改自定义
`model_providers` 的 `base_url` / `wire_api` / `requires_openai_auth` 或 `auth.json` 的读法。和接中转有关的：

- 0.174.0 每个请求多带 `x-codex-exclude: tools,usage.attribution` 和
  `x-codex-exclude-stream-fields: delta.sequence_number,reasoning.added.encrypted_content`（#62863、#63219、#63461、#63479），
  请 Responses 接口别再回显工具清单、每项用量归属和几个流式字段。中转不转这两个头，上游照常回全部字段；转了，上游少回这几项。
- 0.174.0：终端里 OpenAI 型号的推理摘要默认 Auto（#62904）。0.155.0 那次就是默认要摘要、中转拒收。沙箱里接星芒这份配置，
  `exec` 与交互模式发出的请求都没有新加 `reasoning.summary`（`reasoning` 两版都是 `{effort, context}`）。
- 0.174.0：登录时给自定义网关的引导设置、从 HTTPS 网关的 `/models` 自动列型号（#63807）。我们写本地 `model_catalog_json`，不走这条。
- 0.173.0：MCP 连接默认共用（#62552）；Responses WebSocket 几处修复。我们写 `supports_websockets = false`，只走 HTTP。

随包型号名单：`rust-v0.174.0` 的 `models.json`、`LICENSE`、`NOTICE` 与 `rust-v0.172.0` 逐字相同（sha256 `d50b6749…3068` 不变），只换 tag 与提交号。
`openai_models.rs` 必填字段不变：删了名单里没用到的可选字段 `web_search_provider`（连同它的枚举），加了几个可选字段
（`collaboration_modes.initial`、`stop_agent`、`builtin_tool_namespaces` 等），字符串字段换成内部缓存类型，读法不变；
`codexModelCatalogEntryProblem` 核的那些枚举都没动。

沙箱（0.172.0 一起重跑当对照，只测 HTTP 一路）：按星芒模板写的 `config.toml` 两版都读得进，`codex doctor` 列出的改动项相同，
生图技能仍关着；`codex debug models` 都列出 14 个型号；`codex exec` 只发一次 `POST /v1/responses`，请求体字段与取值两版一样，
请求头只多上面那两个。假接口分两种回法各跑一遍：照常回全部字段（中转不转这两个头的情形），和按头省掉 `sequence_number`、
`encrypted_content`、回显的 `tools`、`usage.attribution`（中转转了的情形），两版 `exec` 都收完回复、退出码 0。
每周巡检同一天另核了 `--no-daemon exec`（`gpt-6.2-sol`、`gpt-6.1-sol`）、手机遥控那一路 `app-server` 走到 `turn/completed`、
「接对话」两路（`collaborationMode` 再接答回来一字不差；`turn/start` 的 `additionalContext` 在 `gpt-6.2-sol`、`gpt-5.5` 上都送到模型），
tmux 第一屏只多输入框上下两条分隔线（评估在 `/mnt/project-files/CLI每周巡检/2026-12-07-Claude-Codex评估.md`）。

中转实测：2026-12-07 `cli-relay-probe` 在 `solov` 上用默认型号真跑 0.174.0 通过，带着那两个请求头照常拿到回复。这一步只证明请求能走通；中转按少回的字段记账准不准，探测看不到，要看中转后台。`solov-api` 照 11-09 的决定不测。

**Codex 0.171.0 → 0.177.3（2026-12-12）：放开 GPT-6.3 Astra 的「持续」档。**

GPT-6.3 Astra 12-11 发布，中转的 GPT 分组当天就上了（公开价目表 `/api/pricing`，倍率同 6.2 Astra）。名单停在 `rust-v0.171.0`
时，星芒按「资料里还没有的新 GPT 型号借同系列旧一档」把它写进菜单（借 `gpt-6.2-astra`，推理档到 Ultra 为止），所以客户选得到
它，但选不到它独有的第七档「持续」（`persistent`，官方描述 Keep working on long-running tasks）。yoyo 12-12 回「持续放开」。

「持续」在请求里写成 `reasoning.effort = "disabled"`（`codex-rs/protocol/src/openai_models/reasoning_effort.rs`），另加一段
`<persistent_mode>` 开发者消息；0.177.0 起再加每轮 24 小时预算（每 12 小时续一次）和一段截止时间的开发者消息，并自动打开当前时间提醒
和 sleep 工具。`persistent` 这个取值 0.155 起就有，所以旧版命令行读到它不会报错，只是没有 24 小时预算那一段。

随包型号名单换成同一 tag `rust-v0.177.3`（提交 `58a34cdec07973026e933ce8ee6d436df11d22b9`，sha256 `46a084eb…d64d8cb`）：比 `rust-v0.171.0`
只多 `gpt-6.3-astra`（七档 low…ultra 加 persistent，官方标 `minimal_client_version` 0.177.0，输入可带 audio），其余型号只改了 `priority`，
`gpt-6.2-astra` 的描述改成「Previous generation…」；`LICENSE`、`NOTICE` 不变；`openai_models.rs` 的必填字段与固定取值不变。

**没升级命令行的客户**：以前 `fitCodexModelCatalogToCli` 把官方标的最低版本比命令行新的型号整项去掉，换了这份名单，命令行停在 0.177.0
以前的客户就会从菜单里丢掉 GPT-6.3 Astra（换之前借 6.2 Astra 资料时他们是看得到的），默认型号选它的连整份名单都写不成。现在改成借：
从官方名单里这一版命令行读得懂的同系列型号挑最新的那一项借资料（跟账号上了资料里还没有的新型号时同一套 `borrowCodexModelEntry`），
菜单里照样有它，只是没有「持续」。同一条规则也让命令行停在 0.166.0 以前的客户重新看得到 GPT-6.2 Sol / Astra（借 6.1 Sol、6 Astra
的资料；以前是直接去掉）。不是 GPT 对话型号（DeepSeek、出图型号）照旧不借；比 0.147.0 还旧、整份读不了的照旧整份撤掉。

0.172.0～0.177.3 的 release note 读过（从 tag 指向的发布提交里读，补丁版 0.177.1～0.177.3 一起看），没有一条改自定义 `model_providers`
的 `base_url` / `wire_api` / `requires_openai_auth` / `auth.json` 的读法。跟星芒写的配置沾边的几条：已登录请求带 installation ID 头
（#65183）；服务商可选 `usage_url`，能显示本月花费（#65168，要服务端出接口，记着）；托管的推理服务商白名单（#65776，只管企业托管配置）；
网关地址允许本机 HTTP（#66319）；0.174 起 HTTPS 自定义服务商启动时探 `{base_url}/models`，格式不认就退回随包名单（#63807，星芒写的
`model_catalog_json` 照样生效）；0.177.2、0.177.3 把 GPT-6.3 Astra 设成默认、在 Bedrock / Vertex 上藏起「持续」（#67276）。

**2026-12-17 改：带「持续」档的型号命令行 0.155.0 起就照写官方资料。** 这份名单命令行和桌面端共用一份，桌面端自带的 Codex
常常比客户装的命令行新（26.1212 带 0.178.0-alpha.5）。无影云电脑上命令行停在 0.171.0，星芒给 GPT-6.3 Astra 借了 6.2 Astra 的资料，
桌面端设置里的「Persistent 模式」和菜单里的「持续」也跟着没了。yoyo 回「持续赶进」：推理档位里带 `persistent` 的型号，要求的命令行版本
最多到 `codexPersistentLevelMinimumCliVersion`（0.155.0，`persistent` 这个取值从这一版起认得；下面八个版本读整份名单那一条就是依据），
不再按官方标的 0.177.0 借旧一档（`codexModelRequiredCliVersion`，`fitCodexModelCatalogToCli` 和 `codexModelCatalogRequiredCliVersion`
都用它）。代价：0.155.0～0.176 的命令行菜单里也有「持续」，选了照常能用，只是没有 0.177 起的 24 小时预算和截止时间提醒。别的型号照旧按
官方标的版本筛；借资料只从比它旧的同系列里挑（命令行 0.160.0 时 6.3 Astra 照写，6.2 Astra 照旧借 6 Astra）。以后换名单、出现新的
带「持续」档的型号，先核 0.155～0.176 读它会不会报错，会就把这个下限抬上去。

沙箱（本机假接口，0.171.0 一起重跑当对照，只测 HTTP 一路）：

- `npm run smoke:cli-config -- --compare-with origin/main`：三家双站都过，Codex 两版只差两个新请求头 `x-codex-exclude`、`x-codex-exclude-stream-fields`。
- 0.177.3 选「持续」跑 `codex exec`：请求里 `reasoning` 是 `{ effort: "disabled", context: "all_turns" }`，带 `<persistent_mode>` 和 24 小时预算两段开发者消息，拿到回复。
- 新名单交给八个版本读（0.155.0-alpha.16.3、0.159.0-alpha.12.1、0.167.0-alpha.3.2、0.169.0-alpha.11.1、0.171.0、0.174.0-alpha.17、
  0.176.0-alpha.10.1、0.177.3，前几个是各批桌面端自带的那版）：按各自版本筛过的那份和不筛的整份，`codex debug models` 都列出 GPT-6.3 Astra，
  `codex exec` 用它都拿到回复；整份名单下 0.159～0.176 选「持续」也都发出 `"disabled"`、拿到回复（没有 24 小时预算那一段）。
- 桌面端读的 `app-server` 的 `model/list`：0.177.3 和 0.176.0-alpha.10.1 上 GPT-6.3 Astra 的档位都带 `persistent`，且是默认型号。
- 手机遥控「接对话」（见「谁来跑：每周巡检」）：0.171.0、0.177.3 上用 `gpt-6.2-sol`、`gpt-5.5`、`gpt-6.3-astra` 各跑一遍，`collaborationMode`
  答回来一字不差，`additionalContext` 都送到、同一段只出现一次、换进程后还在记录里。`codex resume <UUID>`、`--no-daemon` 都还在。
- tmux 里开交互模式看第一屏：两版一样（0.177.3 只是输入框上下多了分隔线），右下角照旧是容器没装 bubblewrap 的「⚠ 1 warning」；`/model` 里
  「OpenAI base URL is overridden」那行提醒两版都有。0.177.3 选 GPT-6.3-Astra 后档位列出「Persistent — Keep working on long-running tasks」，
  Max、Ultra 照旧收在「More reasoning…」里。

中转实测（#2359）：2026-12-12 `cli-relay-probe` 在 `solov` 上默认型号一轮、`gpt-6.3-astra`「持续」一轮都真跑通过，中转收 `reasoning.effort = "disabled"`；`solov-api` 照 11-09 的决定不测。

**Codex 0.177.3 → 0.177.4（2026-12-14 每周巡检）。**

0.177.4 是补丁版，tag 的发布提交里只有「Full Changelog」一行，区间内只多一个提交 #67501（*Stop inheriting the source turn’s access program
for composer predictions*）：输入框的预测建议不再沿用上一轮的访问资格，删掉 `thread/sample` 里和 HTTP / WebSocket 请求前那道核对。
那是 ChatGPT 登录、桌面端那一路的东西，没有改自定义 `model_providers` 的 `base_url` / `wire_api` / `requires_openai_auth` / `auth.json` 的读法。

随包型号名单：`rust-v0.177.4` 的 `models.json` 与 `rust-v0.177.3` 逐字相同（sha256 `46a084eb…d8cb` 不变），`openai_models.rs` 与
仓库根的 `LICENSE`、`NOTICE` 没动，只换 tag 与提交号（`50c90d2e9294930c2a5ee77eb106498f1e2a096e`）。

沙箱（本机假 Responses 接口，`supports_websockets = false`，0.177.3 一起重跑当对照）：两版 `codex debug models` 都是 15 个型号、逐字相同；
`codex exec` 与 `codex --no-daemon exec` 用 `gpt-6.2-sol`、`gpt-6.1-sol` 都拿到回复，请求头名、`x-codex-exclude` 与
`x-codex-exclude-stream-fields` 的值、请求体字段两版逐项相同；手机遥控那一路（`app-server`）走到 `turn/completed`；「接对话」两路
（collaborationMode 再 resume 报回、turn/start 的 additionalContext 送到模型）在 `gpt-6.2-sol`、`gpt-5.5` 上和 0.177.3 一样；tmux 第一屏相同。

中转实测：2026-12-14 `cli-relay-probe` 在 `solov` 上默认型号、`gpt-6.3-astra` 的「持续」与 Max 档都真跑通过，网页搜索那一节报「接得住」；`solov-api` 照 11-09 的决定不测。

工具行那句（`userNote`）沿用 0.177.3 的「新增 GPT-6.3 Astra 型号，可选用「持续」推理强度处理长时间运行的任务」（yoyo 12-14「Codex推荐句换回」）：
#67501 只改 ChatGPT 登录那一路，用星芒密钥的客户碰不到；0.2.26 钉的是 0.171.0，升到 0.2.27 的客户换到 0.177.4 真正多出来的就是 6.3 Astra 和「持续」。

**Grok 1.0.92 → 1.0.112（2026-12-14，接手 2026-12-07 每周巡检的 #2318）。**

没有可读的变更记录：程序里「Changelog」那一项从 `x.ai/cli/changelogs` 取，沙箱里连不上；xAI 公开下载目录里没有更新记录文件。
#2318 当时钩的是 1.0.104（那时 `latest` 与 xAI stable 都在它），没合；2026-12-14 npm 上 1.0.93～1.0.112 都发了，`latest`、`alpha`
和 xAI stable（`storage.googleapis.com/grok-build-public-artifacts/cli/stable`）都是 1.0.112，所以直接钉它。

在 1.0.112 上重跑，1.0.92（main 上原来钉的）一起重跑当对照，逐条相同（假接口回的流要带 `created_at`、每条的 `sequence_number` 和
`usage.input_tokens_details`，少了 Grok 报「serialization error: missing field」）：

- `npm run smoke:cli-config -- --compare-with origin/main`：三家双站都过，「Grok CLI `1.0.92` → `1.0.112`：发出去的请求长得一样」。
- 型号名单（K3）：有 `allowed_models` 时 `grok models` 只列 `grok`，去掉后多出 `grok-4.6`、`grok-4.5`。
- 起标题的型号（K4）：`grok -p` 一轮 3 次 `/v1/responses` 都是 `relay-x`；去掉 `session_summary` 后第一次变回 `grok-4.6`。
- 出图地址（K1）：`--always-approve` 下 `image_gen` 打到本地 `POST /v1/images/generations`（型号 `grok-imagine-image-quality`，带 `Authorization`）；
  去掉 `[endpoints] xai_api_base_url` 后会话里记的是「no xAI credential available」，出网代理一条记录都没有。
- 做视频工具（K5）：写了 `video_gen = false` 时发给模型的 25 个工具里没有 `image_to_video`、`reference_to_video`，去掉后是 27 个、多出这两个；
  两版的工具清单逐个相同。
- 钩子：一轮 `-p` 触发 `UserPromptSubmit`、`Stop`×2、`SessionEnd`（事件文件 started、finished×2、ended），配置无解析错误。
- 装插件：本地目录不带 `--trust` 退出码 1、什么都不写，带上一次装好并记进 `[plugins] enabled`。扩展页用到的
  `plugin list --available --json`、`plugin marketplace list --json`、`mcp list --json`、`mcp add`（stdio 带 `-e`、http）、`mcp enable/disable/remove`、
  `plugin enable/disable/uninstall` 两版输出逐字相同。
- 按编号接着聊：`--help` 里仍有 `-r, --resume [<SESSION_ID_OR_TITLE>]`；`grok --resume <UUID> -p …` 接上后两句都在同一份记录里，
  会话目录里的文件和 `chat_history.jsonl` 的字段两版一样。
- tmux 里开交互模式：信任文件夹的提示和进去后的主界面两版一样，只差右侧版本号宽度带来的一格空白。交互模式下两版都对 `x.ai:443`
  连了两次（出网代理拒掉，推测是取更新记录），`-p` 下没有。

**npm 安装脚本多了一个 `gork` 别名**（只影响 macOS、Linux 这两条 npm 路，Windows 装的是 xAI 签名的 exe，不跑这个脚本）。
1.0.112 的 `bin/postinstall.js` 装完 `~/.grok/bin/grok-<版本>` 和 `grok` 链接后，再建一条 `~/.grok/bin/gork` 指向同一个文件，
并在 npm 自己的 bin 目录里 `grok` 旁边放一个 `gork`（星芒那份在一次性的解析目录里，用完就删）。照星芒 Linux 的做法在沙箱里走了一遍
（解析目录里 `npm ci` 跑安装脚本 → `verifyLinuxGrokPostInstall` → `uninstallVerifiedLinuxGrokInstallation`，1.0.92 一起跑当对照）：
安装校验照常通过；卸载删掉 `grok`、`agent` 和 `grok-1.0.112`，**`gork` 这条链接留在 `~/.grok/bin` 里、指向已经删掉的文件**。
客户不会去敲 `gork`，留下的是一条坏链接，不影响再装（安装脚本会盖掉它）；macOS 布局相同，推测一样。要不要让卸载一起删掉它，另开一件。

**Windows**：x.ai 被代理拦，但同一份 exe 在 `storage.googleapis.com/grok-build-public-artifacts/cli/` 上，沙箱能下：1.0.112 的
`windows-x86_64`、`windows-aarch64` 两个包都在（2026-12-14 核过）。跑钩子挑哪个 shell 借 GitHub 的 `windows-latest` 实跑了一次
（临时工作流，核完已删，run 49140322547），1.0.104 和 1.0.112 结果一样，四种电脑钩子事件都写出来了：

| 电脑 | 星芒推的 shell（`resolveGrokWindowsShell`） | Grok 日志里实际用的 |
|---|---|---|
| 有 PowerShell 7、有 Git | powershell | `pwsh` |
| 没有 PowerShell 7、有 Git | bash | `powershell.exe` |
| 有 PowerShell 7、没有 Git | powershell | `pwsh` |
| 都没有 | powershell | `powershell.exe` |

第二行和 1.0.44 的记录（见上文「Windows 上挑哪个 shell」）不一样：有系统自带的 Windows PowerShell 时它不再用 Git Bash。星芒这时写的是
sh 那种单引号写法，提醒照常，是因为 Grok 在 PowerShell 下会给以引号开头的命令补上 `&`（它自带的钩子说明里写着）；路径里带单引号时
两种写法的转义不一样，那种电脑上提醒会失效（推测，没演过）。这一条 1.0.104 起就是这样，不是这次抬版带来的，另开一件改推法。

没做的：Grok 没有中转上的真实请求；Windows 上没装星芒真跑（只跑了 Grok 自己和星芒那段钩子脚本）。

**Gemini CLI 0.60.0 → 0.61.0（2026-09-24）：型号不再被偷换，但换了一种偷换。** 0.60.0 → 0.61.0
上游只有 8 个提交，和中转有关的是两条：

- `ed2ac40df` *fix(core): preserve explicit versioned Flash model IDs*（#29252）：0.60.0 用 API Key 登录时，
  **名字以 `flash` 结尾的型号一律改发成 `gemini-3.5-flash`**。本软件早就靠
  `geminiCliCompatibleModel` 把 `gemini-3.7-flash` / `gemini-3.8-flash` 写成带 `-high` 的名字绕开，
  默认的 `gemini-3.8-flash-high` 也不受影响，所以今天的客户基本碰不到；碰得到的是自己选了别的
  `*-flash` 型号（比如 `gemini-2.5-flash`）的人。
- `62364cb20` *Feat/gemini 3.8 flash 3.5 flash lite*（#29443，以 cherry-pick 进 0.61.0-preview.1）：内置表加了
  `gemini-3.8-flash` 与 `gemini-3.5-flash-lite`，`/model` 菜单里也列着它们；另外给 API Key 这条路
  **新加了一层出网前的改名**（`getBackendModelMappings`）：`gemini-3.5-flash`、`gemini-3-flash` 改发
  `gemini-3.8-flash`，`gemini-3.1-flash-lite` 改发 `gemini-3.5-flash-lite`。这一层在
  `modelConfigs.customOverrides` 之后，本软件改不动。

其余是安全加固（构建文件改动引起的间接提示注入、沙箱文件边界）和一处内部对象展开的修复；设置
文件、`.env`、信任目录、MCP 状态行、base URL 与鉴权那几段代码没有改动。

沙箱实测（空 HOME、`GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL` 指本地假接口、按
`config-files.ts` 写 `settings.json`，看假接口收到的型号）：

| 配的型号 | 0.60.0 实际发出 | 0.61.0 实际发出 |
|---|---|---|
| `gemini-3.8-flash-high`（默认） | 原样 | 原样 |
| `gemini-3.8-flash` / `gemini-3.7-flash`（不经本软件改名时） | `gemini-3.5-flash` | 原样 |
| `gemini-2.5-flash` | `gemini-3.5-flash` | 原样 |
| `gemini-3-flash` | `gemini-3.5-flash` | `gemini-3.8-flash` |
| `gemini-3.5-flash` | 原样 | `gemini-3.8-flash`，且联网搜索那一请求丢了 `googleSearch` 工具 |
| `gemini-3.1-flash-lite` | 原样 | `gemini-3.5-flash-lite` |

- 主型号 `gemini-3.8-flash-high` 下，联网搜索（带 `googleSearch`）、读网页（带 `urlContext`）、
  Auto 模式的分流请求与之后的主请求，两版都只发中转型号。不写改写时 0.61.0 的 Auto 分流改用
  `gemini-3.5-flash-lite`（0.60.0 是 `gemini-3.1-flash-lite`），现有的 `flash-lite` 改写照样接住。
- 在 `/model` 里选 `gemini-3.8-flash` / `gemini-3.5-flash-lite`：旧改写表下 0.61.0 原样发出官方
  型号名，所以两者已补进 `geminiRelayHelperModels`，补后都改发中转型号。
- 完整的本软件模板（含 `ide`、`sessionRetention`、`context.fileName`）加信任目录读 `~/.gemini/.env`：
  0.61.0 正常启动、请求打到 base URL，终端输出与 0.60.0 一致。

**要留意的一点**：中转的 Gemini 分组如果有型号恰好叫 `gemini-3.5-flash`、`gemini-3-flash` 或
`gemini-3.1-flash-lite`，0.61.0 上选它们会被改发成别的型号（见上表），本软件在客户端这边拦不住。
今天默认的 `gemini-3.8-flash-high` 不在其列。没做的：中转上的真实请求（secret 没配，`verifiedSites`
仍为空）。

**Gemini CLI 0.61.0 → 0.62.0（2026-10-05 每周巡检）。** v0.62.0 的 release note 大多是 PTY、终端、OAuth 刷新
的修复，没有一条碰到 `GOOGLE_GEMINI_BASE_URL`、`selectedType`、`.env` 或 `modelConfigs`；「Added support for
Gemini 3.8, Flash 3.5, and Flash Lite models」那条在 0.61.0 已经以 cherry-pick 进来（见上一段）。装上两版对比
bundle：`DEFAULT_MODEL_CONFIGS` 整个对象逐字相同，出网前改名的 `getBackendModelMappings` 也逐字相同，所以
上一段补过的改写表不用再动。沙箱实测（同上一段的做法，按 `config-files.ts` 写 `settings.json` 与 `.env`）：
`gemini -p` 默认发 `gemini-3.8-flash-high`；`-m gemini-3.8-flash`、`-m gemini-3.5-flash-lite`、
`-m gemini-3.1-flash-lite` 都改发成 `gemini-3.8-flash-high`，Key 走 `x-goog-api-key`。没做的：中转上的真实请求。

加第四个工具只需要填上它的 `recommended`，其余代码不用动；要让中转实测也覆盖它，还得在 `scripts/probe-cli-relay.cjs` 的 `probeRunners` 里加一条。

## 谁来跑：每周巡检

名单越旧，默认装的版本离上游越远；而没人盯着的话，它只会在客户报障那天才被想起来。所以有一条每周的巡检例程（Routine）替人盯着：

- **名字**：`四家 CLI 新版每周巡检`（2026-10-01 前叫「Claude Code 新版每周巡检」，只看 Claude Code；2026-10-13 起只看 Claude Code、Codex、Grok 三家，Gemini CLI 随后于 2026-10-14 下线，名单里它那条不再抬）
- **频率**：每周一 01:00 UTC（北京时间周一 09:00）
- **它做什么**：三家各取 npm `latest`（Grok 再和 xAI stable 取小），和名单比。都一样就只回一句「本周三家无新版」；有新版的逐个读上游变更记录——Claude Code 读仓库的 `CHANGELOG.md`，Codex 读 GitHub Releases 的 `rust-v*`（仓库里的 CHANGELOG 只是占位），Grok 没有可读的变更记录、只能装上新版在本地假接口重核配置。没有回归就抬推荐版本，有回归就加 `blocked`；一次巡检只开**一个草稿 PR**，含文档与 `changes/unreleased/` 分片。某个工具已经有别的 PR 在抬，就不再为它开，改为把评估结论交给那条线程。
- **它不做什么**：不自己合并。抬版本的 PR 一律留给人复核——中转实测没跑过、或者跑红了，都不许合。
- **抬 Codex 推荐版本时顺手换随包型号名单**（`bundled-catalog/codex-models/models.json`，步骤见同目录 README）：桌面端菜单靠它列出中转开着的新 GPT 型号，名单停在旧 tag 上，新型号就进不了菜单。新名单里型号标的最低版本比客户的命令行新时，那个型号借同系列旧一档的资料照样列出（`fitCodexModelCatalogToCli`，2026-12-12 起），不用为了没升级的客户压着名单不换。
- **抬任一家推荐版本前看一眼按编号续接的参数还在**（0.2.25 起记录页每条都能「继续对话」）：`codex resume <UUID>`、`claude --resume <UUID>`、`grok --resume <UUID>`，`--help` 里各有一行（2026-11-25 在 Codex 0.171.0、Claude Code 2.1.330、Grok CLI 1.0.92 上核过，2026-12-14 Grok CLI 1.0.112 上复核）。参数由 `tool-installation.ts` 的 `cliResumeArgv` 写死，编号只放 UUID；哪家改了名字，记录页的「继续对话」就打不开那一家，先改这里再抬。
- **抬 Codex 推荐版本前在沙箱里重核手机遥控的「接对话」**：接着电脑上已有的对话时，遥控的规矩（不发密钥和密码、回复简洁、别出这个文件夹）走 Codex 的两个试验字段（`initialize` 要带 `experimentalApi: true`）。一是 `collaborationMode`：接上时用 `thread/settings/update` 写一次，再 `thread/resume` 一次核答回来的一字不差（`codex-remote-service.ts` 的 `applyRemoteRules`），核不上就对手机和电脑页说「当前 Codex 版本暂不支持继续已有对话」，客户也就用不上这个功能了。二是 `additionalContext`：之后手机上每一句的 `turn/start` 都带 `{ xingmang_remote_rules: { value: 规矩, kind: "application" } }`（`buildRemoteRulesContext`），Codex 把它包成 `<xingmang_remote_rules>…</xingmang_remote_rules>` 作为 developer 消息发给模型，同一段只发一次。真正把规矩送到模型的是第二个：Codex 先用型号名单里的 `model_messages.collaboration_modes`，没有才用 `collaborationMode` 里写的，随包名单里 GPT-6 系列都带着，所以第一个在 GPT-6 上只起「核这一版认不认试验字段」的作用（2026-11-30 巡检查出，源码在 `codex-rs/core/src/context/world_state/collaboration_mode.rs`）。抬之前照这个跑一遍：起新版的 `codex app-server --listen stdio://`（模型指本机假接口），开一段对话聊一句；换一个进程 `thread/resume` 它，发 `thread/settings/update`，再 `thread/resume` 一次看答回来的 `collaborationMode.settings.developer_instructions` 一字不差；再用带 `additionalContext` 的 `turn/start` 发一句，假接口收到的请求里应当有 `<xingmang_remote_rules>` 那段 developer 消息，**`gpt-6.2-sol` 和 `gpt-5.5` 各跑一次**；同一进程再带一次发下一句，那段只出现一次；换一个进程不带它接着发，那段还在记录里。哪一步对不上就先别抬，在 PR 里写清楚变了什么。2026-11-23 在 0.169.0 和 0.171.0 上跑过前半（当时只看了 `gpt-5.5`）；2026-11-30 在 0.169.0、0.171.0、0.172.0 上用 `gpt-6.2-sol` 和 `gpt-5.5` 跑全了，`additionalContext` 三版都送到；把 `collaborationMode` 写错名字时 Codex 照样回成功，再接答回来的就没有这段话，客户端就是靠这一点认出来的。`additionalContext` 写错名字 Codex 也照样回成功，客户端核不出来，只能靠巡检这一步看假接口收到的请求。

npm 上的 `stable` 这个 dist-tag **不能用作判断依据**：它曾经指向 `2.1.267`，而那个版本正落在名单里 2.1.265–2.1.268 那条不兼容区间内。只看 `latest`。

## 谁来验：CI 里的中转实测

「这个版本在我们的中转上能用」这句话，过去只有上游 changelog 作背书。但名单挡住的三次回归都是 **CLI 自己发出的请求**被第三方端点拒掉——用 `curl` 手搓一个请求验证不了，出问题的正是 CLI 构造请求的那一段。

所以 quality 工作流里有一个 `cli-relay-probe` 作业（`scripts/probe-cli-relay.cjs`）：

- **什么时候跑**：PR 改到 `electron/cli-verified-versions.ts` 或本文档时。别的 PR 改不动这个答案，不值得对生产中转发真实请求。
- **跑什么**：名单里**每一个**填了 `recommended`、且脚本里有探测办法的工具各装一次那个版本，再对 `relay-sites.ts` 里的**每个**中转站点各跑一次最小请求，结论写进 job summary。今天是 Claude Code、Codex 两个工具 × `solov` 一个站点 = 两次真实请求，外加下面 Codex 那一轮「持续」和 Claude Code 那一次结构化输出检查（Grok 还没有探测办法；Gemini CLI 2026-10-14 下线后不再探测；历史账号站 `solov-api` 2026-11-09 定不测，见上文，summary 里照样列出并写明没测）。
  - Claude Code：`claude -p --output-format stream-json --verbose`，凭据走 `ANTHROPIC_AUTH_TOKEN`。输出格式只改本地打印、不改请求体；用它是因为纯 `-p` 在重试期间什么都不打，被超时杀掉时只剩退出码 143，stream-json 会把每次重试的 HTTP 状态打出来，脚本据此归类。
  - Codex：`codex exec`，配置是一份与 `config-files.ts` 的 `buildCodexRelayConfigTemplate` 同形的 `config.toml`（`wire_api = "responses"`、`model_reasoning_effort = "xhigh"`）。
  - Codex 另跑一轮「持续」（2026-12-12 加）：随包名单里第一个带 `persistent` 档的菜单型号（今天是 `gpt-6.3-astra`），同一份配置只把 `model_reasoning_effort` 换成 `"persistent"`（`codexPersistentProbeModel`）。「持续」在请求里写成 `reasoning.effort = "disabled"` 加一段持续模式的开发者消息，跟别的档位不是一回事，中转和它背后的上游认不认，默认型号那一轮测不出来。它跟默认型号那一轮一样算数：被拒就红，客户在菜单里选得到的档位不能是中转不收的。summary 表格「工具」那一格写成「Codex（「持续」档 gpt-6.3-astra）」。名单里没有带这一档的型号时不跑。
  - Claude Code 另跑一次「中转收不收结构化输出」（2026-11-17 加）：Claude Code 起对话标题、找记忆、跑提示钩子时发的是带 `structured-outputs-2025-12-15` beta 和 `output_config.format` 的请求，中转不收时这几样**静默失败**，客户只看到首页「最近对话」没有标题、显示第一句话（本地假接口上对 2.1.319 实测过，`CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS` 能让标题回来）。
    - 起标题只在交互模式里发，`-p --json-schema` 走的是一个工具，都测不到；能让 `-p` 发出同一种请求的是提示钩子（`type: "prompt"`，同一个型号、同一个 beta）。所以这一次在临时 HOME 的 `~/.claude/settings.json` 里放一个放行的 `UserPromptSubmit` 提示钩子，加 `--debug-file`，看 CLI 自己的调试日志：有「Hooks: Model response:」（2.1.326 之后的版本改记「Hooks: Prompt hook condition was met / was not met / judged impossible」或「error parsing response as JSON」，都说明拿到了回答）算收，「prompt-hook evaluator API error」带 400 算不收，别的算没测出。这一次多花两次很小的请求（钩子一次、提示本身一次）。
    - **它不让作业变红**：收不收是中转的能力，不是推荐版本的回归，不该挡住抬版本。结论单独写在 summary 的「中转收不收结构化输出」一节；看到「不收」，就在 `config-files.ts` 写 Claude Code 配置的地方加上 `CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS`。
    - 调试日志的写法是 CLI 自己的，哪天改了这一节会变成「没测出」，那时照新写法改 `classifyStructuredOutputProbe`。先在本地假接口上把四种情形（钩子拿到 `{"ok":true}`、拿到不是 JSON 的回答、被 400 拒、一直 5xx）新旧两版各跑一遍，确认真是写法变了再改。钩子 30 秒内没等到回答（中转慢或上游 5xx 在重试）也算「没测出」，说明里写明是这一种；别的「没测出」会带上最后一行钩子日志（2026-12-07 加：那天 2.1.337 在 `solov` 上报了「没测出」，本地四种情形 2.1.333、2.1.337 写法逐字相同，当时的说明分不出是哪一种）。
- **为什么连接自检不能代替它**：自检只读模型清单，而 CLI 真正打的端点各不相同（Claude 的 `/v1/messages`、Codex 的 `/responses`），请求体更是天差地别。0.155.0 那类回归改的正是请求体。
- **密钥**：仓库 secret `XINGMANG_CLI_PATROL_KEY`，一把额度很小的测试 Key，在 GPT 分组。new-api 一把令牌只属于一个分组，所以 Claude 另用 `XINGMANG_CLI_PATROL_KEY_CLAUDE`（Claude 分组，2026-11-09 加）；没配这把时 Claude 退回共用的那把。
  - 每把 Key 要落在它那个工具的分组里（`catalog.ts` 的 `managedCliKeyProfiles`：`Claude-MAX订阅` / `GPT-中转/订阅`）。分组不对时，中转会答「分组 GPT 下模型 claude-opus-5-5 无可用渠道」这样的话（11-09 第一次真跑，Claude 用 GPT 分组那把就是这样）。
  - 探测脚本把这种回答单独归成 `group` 一类并在 summary 里写清「换一把覆盖该分组的 Key」，**不会**把它误报成「这个版本不能用」。
  - Claude Code 从子进程环境变量拿 Key。Codex 对自定义 model provider **不认** `OPENAI_API_KEY` 环境变量（对 0.155.1 实测：设了这个变量，请求里 `auth.header_attached=false`），只读 `$CODEX_HOME/auth.json`，所以它那一份是以 0600 写进一次性临时 HOME 的，跑完即删。两种路径都不经 argv——argv 在共享主机上是全员可读的。
- **没有配密钥时**：作业照常通过，但 summary 里明确写「未在中转实测」，并列出这次本该探测的是哪几个工具的哪几个版本。一句诚实的「没验证」比一个看着绿的空作业有用。
- **子进程的标准输入一律关掉**：2026-11-09 第一次带密钥真跑，四次全部「原因未归类」。原因是脚本没关子进程的标准输入：Codex 0.167.0 的 `exec` 一直停在「Reading additional input from stdin...」直到超时；Claude Code 等 3 秒才放弃。超时现在单独归成 `timeout` 一类，不再报成一个光秃秃的退出码。
- **结论怎么读**：只有「端点拒绝了 CLI 发出的请求（400 类）」才说明这个版本不能推给客户。分组不对、401/403、额度不足、5xx 是**探测本身坏了**，作业同样变红，但那是去换密钥或等中转恢复，不是去改名单。

跑通之后，把跑通的站点 id 写进对应那条 `recommended` 的 `verifiedSites`。

## 谁来兜平时：CI 里的主链路冒烟（不要密钥）

中转实测只回答「线上中转认不认这个版本」，而且要真密钥、只在改名单时跑。平时更常见的坏法是另一种：改了写配置的代码、默认型号或站点地址，或者新版 CLI 不再认星芒写的某个键，客户新装以后第一句话就报错，四道自查和单测全绿（0.2.24 深查·测试和CI CV-1）。所以 quality 工作流里另有一个 `cli-config-smoke` 作业（`scripts/cli-config-smoke.cjs`，2026-11-17 加），本地是 `npm run smoke:cli-config`：

- **什么时候跑**：每个改了代码的 PR（文档单改不跑），在 quality-gate 里是必过项。写配置的代码牵着五十多个模块，按文件挑触发条件一定会漏，而这一项不要密钥、不碰线上，跑一次十几秒到一两分钟。
- **跑什么**：名单里钉住的 Claude Code、Codex、Grok 各装一份（npm 官方源，装进 `node_modules/.cache/xingmang-cli-config-smoke/`，不装全局）；对 `relay-sites.ts` 的每个站点，用主进程真正写配置的 `saveProviderConfig` 把配置写进临时主目录，参数照 `config-save-service.ts` 登录后自动写的那一笔（`merge`、账号能用的型号、Claude 的状态行、三家的提醒钩子、Codex 的型号名单）。写完只把文件里这个站的正式地址换成本机假中转（`scripts/cli-config-smoke-relay.cjs`）的地址，别的一个字不动；换不到算失败，换完还留着任何一条线上地址（两个站全部线路和别名）就不跑，保证不对线上发请求。
- **怎么判**：CLI 的环境里只有 `PATH`、`HOME`、`LANG`，不带 runner 上的 `ANTHROPIC_*`、`OPENAI_*` 和代理变量，能用的只有星芒写的那份配置。跑一句话（Claude Code、Grok 用 `-p`，Codex 用 `exec`），要求正常退出、打出假中转的回答、对话请求送到了假中转、带的是写进去的那把假密钥、型号是配置里那个。
- **Codex 走 WebSocket**：星芒给 Codex 写的是 `supports_websockets = true`，假中转也接 WebSocket，并且照 new-api 只认 `response.create`、`response.cancel`，别的消息类型回 400 并让这一项变红（#1572 的 `response.interrupt` 就是这一类；一句话的 `exec` 不会发它，这里兜的是以后哪一版在一句话里就发）。
- **抬版本对照**：PR 上另外拿 base 上钉的版本跑一遍，推荐版本变了的工具，把新旧两版发出去的请求（路径、请求头名、`anthropic-beta`、`OpenAI-Beta`、`anthropic-version` 和 `x-codex-beta-features` 的值、请求体字段、WebSocket 消息类型）列成差异表写进 job summary。**只报不拦**：新多出来的东西，就是要在真中转上重点看的。2026-11-17 对 #1880 试过：Claude Code 2.1.319 → 2.1.326、Codex 0.167.0 → 0.169.0，一句话的请求长得一样。
- **每周巡检怎么用**：抬版本以前在沙箱跑 `npm run smoke:cli-config -- --compare-with origin/main`（分支上已经改了名单），把「抬版本对照」那一节贴进 PR 正文，代替以前手工起假接口对比 `-p hi` 的那一步。交互模式的第一屏（auto mode 弹窗那一类）这里测不到，照旧另开真终端看。
- **测不到的**：Windows 和 macOS（作业只在 Linux 上跑；配置写法三个平台基本一样，钩子在 Windows 上的写法不同）；真中转认不认（那是上一节中转实测的事）；交互模式和多轮对话；Claude Code 在 root 下要声明沙箱（`IS_SANDBOX=1`，云端容器里脚本自己加，CI 的 runner 不是 root）。

## 不要做的事

- 不要把 `recommended` 写成 `latest`、`^2.1.0` 这类范围或 dist-tag。IPC 侧只接受精确 semver（`ipc.ts` 的 `parseCliInstallVersion`），范围表达式会让 npm 自己去决定装什么，等于绕过名单。
- 不要为了「让用户拿到新功能」把过期的 `recommended` 留着不动——名单越旧，默认装的版本离上游越远。上游发了新版就跑一次验证。

## Codex 桌面端的已知问题表

桌面端从微软商店 / 镜像装，装哪一版不归星芒定，所以没有「推荐版本」，只有一张已知打不开的版本表：
`electron/codex-desktop-known-issues.ts` 的 `codexDesktopKnownBrokenVersions`。命中时首页桌面端那一行、
打开失败的提示框都会说「这一版已知在部分电脑上无法打开」，并给「改用 Codex CLI」。

- 加一行：上游确认（或真机复现）某一版在 Windows 上自己起不来时，写商店包的四段版本号，注释里写上游 issue 号。
- 删一行：商店出了新版、真机核过能打开之后，下一版把旧版那一行删掉。不删也不会误报新版，只是多留一行死数据。
- 不做「退回上一版」：商店会把退回去的版本自动更新回来，镜像的上一版是哪一版也核不了（第十九批 7）。
