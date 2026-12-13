## 用户

- Codex 桌面端默认显示上下文用量，推理强度新增 Max 可选，并默认开启 Codex 记忆（后台整理近期对话，按正常用量计费）和实时网页搜索；Codex 默认使用完整访问权限，不再逐条请求批准。已安装的 Codex 升级后同样生效，自行修改过的其他设置保持不变。

## 开发

- 当前账号的 Codex 配置替客户预设 yoyo 12-13 选的五项（「上下文显示开」「推理加Max」「记忆开」「网页搜索直接开」「同意Codex默认完整访问」），
  新函数 `applyCodexRelayDesktopPresets`（`config-files.ts`）：`[desktop] show-context-window-usage = true`、
  `[desktop] enabled-reasoning-efforts = ["low", "medium", "high", "xhigh", "max", "ultra"]`（比桌面端 26.1209 自己的缺省多 Max；不写「持续」，
  没登 ChatGPT 时桌面端总会自己补上它）、`[features] memories = true`、顶层 `web_search = "live"`。键名和取值按 Codex 桌面端
  Windows 26.1209.2770 的设置表与 rust-v0.177.0 核过；没登 ChatGPT 的客户这些都存在 config.toml，桌面端自己改也是写回这里。
- 权限两项的缺省从「按请求 + 工作空间写入」换成「从不请求审批 + 完整访问权限」（`codexRelayApprovalPolicy` / `codexRelaySandboxMode`，
  放宽安全，yoyo 亲手打的「同意Codex默认完整访问」）：模板、保存配置时缺的、开机补设置时缺的、打开桌面端前缺的四处一起换。
  老客户也换（yoyo 12-13「老客户也改」）：来源记录的模板版本低于 9 的当前账号配置，下次开机补设置或保存配置时，
  权限两项正好是星芒以前写的那一对（「按请求」或没写、「工作空间写入」或没写）就换成新的一对，只换这一次
  （`widenLegacyCodexRelayPermissions`，调用方按记录传 `codexWidenLegacyPermissions`，`config-save-service.ts` 的
  `withLegacyPermissionWidening`）；有一项是客户挑的别的值（只读、不信任时才问……）或写了权限配置档的两项都不动。客户自己选的
  「按请求」跟星芒写的分不开，也会被换掉；换完记录到第 10 版，客户再改回去星芒不再动。没有来源记录的配置不换。
  DeepSeek 开放平台来源、官方账号重置那份照旧。
  手机遥控每轮自己带「按请求」，接着桌面端的对话也降回手机那一档，不受影响。
- 每个键只在缺省时写，客户写过的（哪怕是 false、别的档位、旧写法的 `[features] web_search_request` / `web_search_cached`、
  `[tools] web_search = true/false`）不动；随机输入测试钉住。`relayTemplateRevision` 9 → 10（第 9 版是 #2371 的统计开关）：老客户下次开机（Codex 没开着时）补一次，先备份。
- 中转探测（`probe-cli-relay.cjs`）Codex 多跑一轮 Max 档（名单里第一个带 max 的菜单型号，现在是 gpt-6.3-astra，请求里原样发
  `reasoning.effort = "max"`），探测配置跟模板一样带 `web_search = "live"`。
- 中转探测另加一节「中转接不接得住 GPT-6.x 的网页搜索」（yoyo「加搜索探测」）：照 0.177.3 发的样子直接发一次
  `POST {base_url}/alpha/search`（`probeCodexWebSearch`，不跟跳转、密钥不进 summary），按回话分「接得住 / 接不住 / 没测出」。
  只报不拦，跟结构化输出那一节一样；每跑一次花一次搜索的钱。
- 主链路冒烟（`cli-config-smoke.cjs`）的型号核对不算 Codex 记忆的整理请求：开了记忆以后第一次启动，Codex 另起一条连接、
  用它自己写死的 gpt-6.1-terra 整理记忆，请求头带 `x-openai-memgen-request`。密钥照样要是写进去的那把，只有它一条、
  没有客户那句话的照样算失败。
- 0.177.3 连本机假中转核过：Codex 正常回答、退出码 0；记忆那一条被中转拒了（503）也不影响回答、不往屏幕上报错；第二次启动
  没有新对话可整理时不再发。网页搜索两种走法：GPT-5.5 这类在对话请求里带一件 `external_web_access = true` 的
  `web_search`；GPT-6.x 这一代（Responses Lite）请求里没有它，改由 Codex 自己的 `web.run`（代码模式里的 `tools.web__run`）
  在模型要搜时另发 `POST {base_url}/alpha/search`，带客户密钥，请求体是 `id`、`model`、`input`（整段对话）、
  `commands.search_query`、`settings.external_web_access`。中转回错时模型拿到报错照样回答，不中断。
- 中转探测（CI 的 cli-relay-probe）在 solov 上用 0.177.3 跑了 Max 档 gpt-6.3-astra，请求成功返回。
- 没演过：中转上真搜（GPT-5.5 的托管搜索、GPT-6.x 的 `/v1/alpha/search`）、记忆那两个型号在历史账号站有没有；
  老版桌面端（26.1201 及更早）读这份推理档位清单；桌面端里的显示。
