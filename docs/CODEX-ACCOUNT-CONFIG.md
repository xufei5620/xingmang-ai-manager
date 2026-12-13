# Codex 账号切换与配置保存

本文对应默认 v2 界面中 Codex CLI / Codex 桌面端配置面板的“使用星芒账号 / ChatGPT 账号”及“保存配置”操作。可从首页工具行的配置菜单进入；两个 Codex 工具行右侧更多菜单中的“非 GPT 模型”会打开同一面板，并预选“非 GPT 模型”筛选。首页工具行不再单独显示该按钮。

## 什么时候写入

- 点击账号来源选项只修改面板草稿；不会立即切换、退出账号或写配置。
- 点击面板底部“保存配置”只打开保存方式选择，显示当前来源或密钥名称、分组、脱敏预览及模型。
- 点击“仅更新账号来源、密钥和模型”才执行 `merge` 保存。
- 点击“重置为初始状态”先显示重置范围，确认“备份并重置”才执行 `reset`。返回或取消保留草稿，不执行写入。
- 保存成功后重新读取配置、工具状态和密钥元数据。保存不会自动启动或强制重启 Codex；正在运行的桌面端需要重新打开才能可靠加载新配置。
- “选择文件夹”是独立操作，选定后立即保存工作目录，不等待上述配置确认。

## 星芒切换到 ChatGPT：保留设置

CLI 和桌面端使用同一个有效 Codex 配置目录。正式版优先使用绝对路径 `CODEX_HOME`，未设置时为用户目录下的 `.codex`；开发版还支持 `XINGMANG_CODEX_HOME_OVERRIDE`。不是每次切换都新建一个 Codex 数据目录。

主进程先检查当前配置属于星芒中转，第三方中转会拒绝切换。文件行为如下，路径均相对于有效 Codex 配置目录：

| 文件 | 操作 |
| --- | --- |
| `config.toml` | 优先恢复已保存的 ChatGPT 配置。没有快照时，从现有配置中移除当前星芒 provider 条目以及顶层 `model_provider`、`model`、`review_model`、本软件写的 `model_catalog_json`，其他字段保留。 |
| `xingmang-config-relay.toml` | 保存当前星芒 `config.toml`，用于以后切回星芒。 |
| `xingmang-config-chatgpt.toml` | 保存/恢复 ChatGPT 来源的配置；已有快照时以这份配置为准。存快照时去掉本软件写的 `model_catalog_json`，官方账号用服务器下发的型号名单。 |
| `xingmang-models.json` | 本软件写的型号名单（见下文「型号名单」），切换时不删：星芒快照和旧备份可能还指向它。 |
| `auth.json` | 恢复当前或快照中的 ChatGPT tokens；有登录态时写入 `auth_mode: "chatgpt"`，不混入星芒 Key。没有可恢复登录态时移除 API Key 和认证选择，之后在 Codex 中登录。 |
| `xingmang-auth-apikey.json` | 保存当前星芒 `OPENAI_API_KEY`。 |
| `xingmang-auth-chatgpt.json` | 保存/恢复官方 tokens 和已有 `last_refresh`；切换不生成新的官方登录令牌。 |
| 上述已存在文件的 `.bak.<时间戳>` | 修改前备份；每个文件保留最近 5 份。 |

星芒和 ChatGPT 各自保存配置快照，切换时恢复目标来源的设置。例如星芒的推理参数不会强行覆盖之前保存的 ChatGPT 推理参数。“保留自定义设置”指保留该来源设置，并非把两份配置所有字段合并在一起。TOML 可能重新序列化，字段值保留不代表注释和排版原样保留。

配置文件提交成功后，还会：

1. 在管理工具数据目录的 `settings.json` 中将 `codex` 加入 `officialProviders`，避免下次启动或登录时自动覆盖官方来源。
2. 尝试在 `config.toml` 的 `[[skills.config]]` 中禁用“星芒AI”技能，并在同目录的 `xingmang-ai-skill-state.json` 记下切回星芒时要不要重新启用。已保存的星芒配置（`xingmang-config-relay.toml`）里技能本来就关着，那是用户自己关的，切回后保持关闭；只有切回时把这份 ChatGPT 配置整份带过去（还没有已保存的星芒配置）才重新启用，已保存的那份一起改，免得切换失败回滚后再切过来又带回这个关（#834 F07）。记录不跟着备份恢复：选着 ChatGPT 账号时在备份页恢复一份星芒配置、里面技能关着的，那个关按用户自己关的记下，之后改用当前账号保持关闭。这个开关是保存后的尽力同步步骤。
3. 清除界面中当前站点 Codex 的“手动填写密钥”来源标记。

该操作不退出管理工具中的星芒账号，不撤销服务端 API Key，不修改 Codex 的会话目录、会话数据库或项目文件，也不会替用户完成浏览器 OAuth 登录。

## 识别实际生效的连接

- 旧的 ChatGPT 快照可能还选着第三方服务。切回 ChatGPT 时撤销外部默认选择、外部接口覆盖及依赖该服务的型号，保留用户的服务定义和未启用的配置表。星芒使用独立服务表，用户修改过的普通服务定义优先于旧快照。需要回到第三方服务时，在「工具配置备份」中选择切换前的完整备份，预览后恢复。仅有 ChatGPT 登录信息无法证明连接指向官方。
- 顶层 `profile` 可能导致新版 Codex 无法新建对话。先备份，只注释这一行并重新检测，保留 `[profiles.*]`。合并兼容跨行内联表、基本字符串里的 `\xHH` 和 `\e`。无法确认合并前后字段一致时停止并保留原文件。
- 已选且受信任的项目可以在 `.codex/config.toml` 另选型号。CLI 按项目目录向上查到仓库根目录，较近的选择优先。星芒保留全局默认值，只向界面报告是否有不同选择，既不改项目文件，也不根据这个型号推断连接变更。

## 星芒配置的保存操作

| 密钥选择 | 保存时的操作 |
| --- | --- |
| 保持当前密钥 | 界面传递空 Key 哨兵，由主进程复用当前本地密钥；不向界面返回完整密钥。 |
| 账号中已有密钥 | 提交 Key ID，由主进程取得对应 Key，使用选定模型。 |
| 自动准备/复用专属密钥 | 按账号实际分组准备或复用工具专属 Key，读取可用模型，确认目标模型，再用所选 `merge/reset` 方式写入一次配置。 |
| 自己填写密钥 | 先检测可用模型；保存时提交输入的 Key、模型及方式。成功后记录手动来源，供以后自动配置时识别。 |

主进程校验 Key 的可用模型和账号/站点状态后才写入。对于 Codex：

- `merge` 优先使用当前星芒配置，或切回星芒时恢复的星芒快照；更新 `model`、`review_model`、`model_provider` 和 provider 的地址、`wire_api`、认证要求。未设置权限策略时补入 `approval_policy = "never"`、`sandbox_mode = "danger-full-access"`（2026-12-13 yoyo 亲手打「同意Codex默认完整访问」），已有值保留；唯一的例外是来源记录早于第 10 版模板、两项正好是以前写的 `on-request` / `workspace-write` 的，换成新的一对一次（yoyo「老客户也改」，`widenLegacyCodexRelayPermissions`）。桌面端那几项预设（上下文用量、推理档位加 Max、Codex 记忆、实时网页搜索）同样只补没写过的，见 `applyCodexRelayDesktopPresets`。
- `auth.json` 和 `xingmang-auth-apikey.json` 写入仅包含 `OPENAI_API_KEY` 的内容；切走前的 ChatGPT tokens 另存为官方登录快照。
- 成功后移除 `officialProviders` 中的 `codex` 并恢复星芒AI技能开关。

## 型号名单：桌面端看不到新型号

用星芒 Key 时，Codex 不问中转有哪些型号，菜单只列它二进制里随版本打包的名单（`codex-rs/models-manager/models.json`），提示词、工具、推理档位也从这份名单取。桌面端自带的 Codex 跟着 OpenAI 自己冻结的版本走：2026-09-30 那一批（26.930.x）带的是 0.159.0-alpha.12.1，名单里没有 9-29 才上的 `gpt-6.1-sol`，中转开了也选不到；硬写进配置，桌面端只显示「自定义」，还退回通用提示词。

所以保存星芒配置时，主进程还会写一份型号名单（`electron/codex-model-catalog.ts`）：

- 来源是随包的官方名单 `bundled-catalog/codex-models/models.json`（原样拷自 openai/codex 的发布 tag，按 sha256 钉住），只挑当前 Key 的模型列表里有的型号，型号资料一个字不改，写成有效 Codex 配置目录下的 `xingmang-models.json`，再在 `config.toml` 顶层写 `model_catalog_json = "xingmang-models.json"`。写入走与 `config.toml` 同一次两阶段提交，名单文件先落盘；内容没变不重写。
- 随包名单里还没有的新 GPT 型号（中转比 Codex 先上架，2026-11-18 的 GPT-6.2 就是这样），借随包名单里同系列最新那一项的资料：只换 `slug` 和显示名（`gpt-6.3-sol` → `GPT-6.3-Sol`），清掉那一项自己的上新提示和「换用新型号」，排在那一项前面（`borrowCodexModelEntry`）。只借比同系列都新的（`resolveOlderSiblingModel`：`gpt-6.3-sol` 借 `gpt-6.2-sol`，`gpt-6.2-terra` 借 `gpt-6.1-terra`），老型号、`-2026-11-17` 这类带日期的快照、认不出系列的不借；一次最多借 6 个，中转回一长串假名字也撑不大文件。不用发版就能进菜单，比 Codex 自己的通用资料近得多；等随包名单换了新的，官方那一项自然顶替。
- 中转上了 DeepSeek 时（2026-12-01 起），DeepSeek 自己给 Codex 的型号资料也随包带着：`bundled-catalog/deepseek-codex-models/models.json`，原样拷自 DeepSeek「接入 Codex」文档，按 sha256 钉住（`bundledDeepSeekCodexModelCatalogSource`），接在官方名单后面一起按账号挑。账号有 `deepseek-flash`、`deepseek-v4-pro` 就写进去；旧名字 `deepseek-v4-flash`、`deepseek-v4-flash-vision-exp` 借 `deepseek-flash` 那份（DeepSeek 文档说旧名字由同一个型号回答）；new-api 的 DeepSeek 渠道还会列出 `-max`、`-low` 这类带推理档位后缀的名字，不进名单。不带它的时候，客户在「换用别家模型」选 DeepSeek，Codex 报 `Model metadata ... not found`、不发 `apply_patch` 改文件工具，默认型号不在名单里我们也不写名单（0.171.0、0.172.0 连本机假接口实测）。两项官方标的最低命令行版本是 0.164.0，低于它只少写这两项。这份读不成只是这次运行不带 DeepSeek，官方名单照用。
- 这份名单会整份替换 Codex 自带的名单，所以只写当前账号能用的型号，Codex 的默认型号也必须在里面（不在的话它丢了官方资料，宁可不写）。账号的型号变了，打开工具前那次每日核对（`tool-model-check.ts`）和开机那次会按新型号重写。开机那次与补设置同一套规矩：只动来源确认是当前账号的配置，Codex 开着或看不出开没开就留到下次，真要改先做一份与保存配置同样的备份。自己填写密钥的要重新保存一次。
- 读这份名单的不只命令行，还有桌面端自带的那份 Codex。读不了它 Codex 就整个起不来（文件丢了、格式不对、空名单都会让命令行退出、桌面端开不了新对话），所以下面任何一条成立就不写，并收回本软件写的那一行：账号的型号随包名单里一个都没有、或挑出来的全是菜单里不显示的；这台电脑上的 Codex 命令行低于 0.147.0（再往上，官方标的最低版本高过本机命令行的型号只少写那一个，比如命令行低于 0.166.0 时不写 `gpt-6.2-sol`、`gpt-6.2-astra`，别的照写；少写的型号要是正好是默认型号，同样整份不写）；桌面端早于 26.917 那一批（版本号前两段就是批次，26.917 自带 0.155.0-alpha.16.3，26.930 自带 0.159.0-alpha.12.1）；名单文件的位置被换成了链接（这时只是不写名单，Key 照常保存）。看不出命令行或桌面端是哪一版时原样不动。命令行和桌面端的版本都在本机探，30 秒内复用上一次的结论，星芒自己装、卸、更新过就作废。
- 版本变了不等联网核对：Codex 命令行装好 / 更新 / 退回之后（还在安装队列里，排在后面的打开不会先撞上）、星芒装好桌面端之后、每次从星芒打开 Codex 之前、开机那次（没登录也做），都先在本机看一眼：本软件写的名单文件丢了、读不进，或读它的命令行 / 桌面端太旧，就只收回 `config.toml`（和切回星芒用的那份快照）里那一行，其余一个字不动；不看账号、也不管工具开没开。打开前那次最多等 3 秒，名单好好的时候不排在别的写入后面。装好命令行或桌面端之后，当天那次核对的结论作废，版本够了下次打开就按账号补上。
- 看不到的读者：星芒只认得出 PATH 上的 Codex 命令行和官方桌面端（正式版和 Beta 版同时装着时只按正式版判断）。IDE 插件自带的 Codex、不在 PATH 上的另一份命令行也读同一份 `config.toml`，它们太旧时星芒不知道；遇到起不来，删掉 `model_catalog_json` 那一行即可恢复。
- 用户自己设的 `model_catalog_json` 保留。切回 ChatGPT 时仅收回星芒管理的名单引用，名单文件留着。星芒只核对有效 Codex 目录内的普通单链接 JSON 名单文件。文件缺失、内容无效或位置无法安全核实时，先备份再检查文件或暂时注释引用，重新检测通过后再打开。
- 桌面端只在启动时读名单，开着的要完全退出再打开才看得到新型号。

随包名单要跟着上游换：抬 Codex 推荐版本时（每周巡检），把同一个 tag 的 `models.json` 整份拷过来，换掉 `bundledCodexModelCatalogSource` 里的 tag 与 sha256，步骤见 `bundled-catalog/codex-models/README.md`；上游只出了加型号的补丁版时也可以单独换（2026-11-18 为 GPT-6.2 换到 `rust-v0.169.1`）。中转开了随包名单里还没有的新 GPT 型号，在下一版带上新名单之前，借同系列的资料进菜单（见上）；认不出系列的照旧看不到。DeepSeek 那份跟 DeepSeek 文档走，怎么换见 `bundled-catalog/deepseek-codex-models/README.md`。

## DeepSeek 开放平台：客户自带 DeepSeek 密钥

2026-12-01 起 Codex 有第四个来源「DeepSeek 开放平台」：客户在 DeepSeek 开放平台自己买的密钥，费用由 DeepSeek 结算，不扣当前账号余额。只有 Codex 命令行和 Codex 桌面端有（两者共用同一份配置）。入口是 Codex 配置框的第四张来源卡，或首页来源菜单「手动填写密钥」下的「DeepSeek 开放平台」（打开配置框并预选这张卡）。界面字以 yoyo 12-01 回「DS正式文案确认」的那版为准，常量在 `electron/deepseek-platform.ts`（`deepSeekKeyMessages`），改一个字都要回去问。

- **验证密钥**：新通道 `config:check-deepseek-key`（入参是密钥明文，照 AGENTS.md I3 登记，成功不记日志）。主进程只问 `GET https://api.deepseek.com/models`（`electron/deepseek-key-check.ts`）：10 秒超时、响应体 256 KB 上限、不跟重定向、回来的地址必须还是这一个，密钥只放在 `Authorization` 头里。401、403 叫「密钥无效」，402 叫「余额不足」，其余（含超时、断网、重定向、读不懂的回答）一律「无法连接」；错误里只留状态码和网络错误的类别，不带对方原话。名单里两个型号一个都没有也算通过（DeepSeek 改了型号名不该把能用的密钥挡在外面）。
- **保存**：`config:save` 带 `source: 'deepseek'`。主进程写之前再验一次密钥，不信界面那次。密钥框留空只在现在就是 DeepSeek 来源时复用 `auth.json` 里那把，别的来源下留空拒绝（当前账号的密钥不会被当成 DeepSeek 密钥发出去）。
- **写什么**：`config.toml` 照 DeepSeek「接入 Codex」文档接一张自定义连接表（默认叫 `deepseek`，被客户自己带凭据的表占着时往后加 `-2`、`-3`）：`base_url = "https://api.deepseek.com"`、`wire_api = "responses"`、`requires_openai_auth = true`、`supports_websockets = false`；`model` / `review_model` 是选的型号（`deepseek-flash` 或 `deepseek-v4-pro`）。密钥不按 DeepSeek 一键脚本写进 `config.toml`，跟当前账号一样写进 `auth.json` 的 `OPENAI_API_KEY`，两阶段提交（I9）。推理档位只认 `low` / `high` / `max`，从别的来源换过来时档位不在里面（模板的 `xhigh` 这类）换成 `high`；没存过当前账号那份、从 DeepSeek 切回时 `max` 换回 `xhigh`。随包的 DeepSeek 型号资料写成 `xingmang-deepseek-models.json`、顶层 `model_catalog_json` 指向它，跟当前账号那份 `xingmang-models.json` 分开放；版本门槛和链接检查同上一节。开机、装完、打开前那几次本机检查也看这份：文件丢了、读不进，或读它的命令行 / 桌面端太旧，只收回 `config.toml` 和 DeepSeek 快照里指向它的那一行，当前账号那份快照不碰（`takeBackCodexModelCatalog`）。
- **来源快照**：同切 ChatGPT 账号那套。离开哪个来源就把那份 `config.toml` 存成它的快照，回到那个来源时先拿快照：离开 DeepSeek 存 `xingmang-config-deepseek.toml`，离开当前账号存 `xingmang-config-relay.toml`，离开 ChatGPT 存 `xingmang-config-chatgpt.toml`，切走前的 ChatGPT 登录照旧存进 `xingmang-auth-chatgpt.json`。DeepSeek 的密钥不另存：`xingmang-auth-apikey.json` 不收它，切回 DeepSeek 要重新填。离开 DeepSeek 时本软件写的那张 DeepSeek 表和 DeepSeek 名单那一行一起拿掉（不然 `auth.json` 换成当前账号的密钥后，接着开 DeepSeek 下的旧对话会把当前账号的密钥发去 DeepSeek）；换到 DeepSeek 时也拿掉切官方账号留下的那张走 OpenAI 的同名表，理由相同、方向相反。客户照 DeepSeek 一键脚本写的、密钥写在表里的那张一个字不动。
- **认出来源**：`classifyCodexConfigProfile` 按当前连接表的地址认（`isDeepSeekPlatformBaseUrl`：只认 `https://api.deepseek.com`，可带 `/` 或 `/v1`，别的端口、用户名、查询串都不算），检查结果带 `codexDeepSeek`，首页按「DeepSeek 开放平台」显示。来源记作「手动填写」：登录、换账号、线路跟随、开机补设置、换掉下线型号这些自动写入一律跳过它；首页「…」菜单的「改用 当前账号」照常能切回去。诊断里 Codex 接着 DeepSeek 开放平台算正常，别的工具指向 DeepSeek 照旧报不是当前账号。

## 重置范围

重置仍使用面板选定的账号来源、密钥和模型，重建该来源的配置。它不是清空账号、密钥、聊天记录或整个用户目录。

| 来源/工具 | 初始配置 |
| --- | --- |
| 星芒 Codex | 使用项目现有初始模板：选定模型及 provider、`xhigh` 推理、`never` 审批、`danger-full-access` 沙箱、`web_search = "live"`、`features.goals`、`features.memories`、`[desktop]` 的上下文用量显示与推理档位清单等；不预设上下文窗口和自动压缩阈值；覆盖当前配置和星芒配置快照。 |
| DeepSeek 开放平台 Codex | 选定 DeepSeek 型号、`high` 推理、`on-request` 审批、`workspace-write` 沙箱，连接表指向 DeepSeek 开放平台，密钥写进 `auth.json`；同步替换 DeepSeek 配置快照，保留当前账号和 ChatGPT 的快照与官方登录凭据。 |
| ChatGPT Codex | `approval_policy = "on-request"`、`sandbox_mode = "workspace-write"`，模型由官方客户端默认值决定。同步替换官方配置快照，避免以后切换把旧设置恢复回来；保留星芒快照和官方登录凭据。保存后仍会同步星芒AI技能禁用项。 |
| 星芒 Claude / Gemini / Grok | 使用各工具既有星芒初始模板，写入选定 Key、模型和中转地址。 |
| 官方 Claude / Gemini | Claude 重建最小 `settings.json`；Gemini 重建 OAuth 登录方式并清空原配置 `.env`。官方登录凭据独立保留。Grok 不提供官方账号来源。 |

权限、MCP、推理等自定义字段若位于被重建的配置中，会被重置；项目级配置、独立 MCP 文件和历史记录不属于这次写入范围。Codex 使用来源快照隔离；Claude/Gemini 重建的是当前工具配置。

所有计划先写入临时文件，再备份、替换；替换失败尝试回滚。主进程检查配置路径，拒绝符号链接等不安全目标。明确重置星芒 Codex 时，不再解析旧星芒快照，损坏的快照可以被备份后替换。

## Codex 非 GPT 模型：协议限制与验证状态

从首页 Codex 工具行右侧更多菜单中的“非 GPT 模型”进入后，选择当前工具已配置的星芒 Key、账号已有 Key 或自行填写 Key，点击“检测模型”，再显式选择本次检测出的非 GPT 模型。面板中也可以在“全部模型 / 非 GPT 模型”之间切换。已登录且保持当前工具已配置的星芒 Key 时，配置窗口打开（或换到另一个工具）就会先自动读一次模型，算作已检测；读不到不提示，仍可点“检测模型”。自动读取只填候选列表，不改已选模型。

筛选按模型名称识别 GPT、ChatGPT、Codex、OpenAI 命名空间及 o 系列，只改变候选列表，不建立模型协议兼容性的结论。已有选择即使不符合筛选也会显示为不可选的当前项；不会自动将它换成另一个模型。未检测、检测结果没有非 GPT 模型或未显式选中合格候选时拒绝保存。使用 ChatGPT 官方账号或“自动准备专属密钥”时，非 GPT 模式会提示切换到已有星芒 Key 或手动 Key，再检测模型。

当前 Codex 自定义 provider 始终使用 `wire_api = "responses"`，保存所选模型 ID 时不会根据模型家族改为 Chat Completions。2026-09-17 使用桌面端内置 `codex-cli 0.153.4` 在临时配置目录运行 `features list`：相同 DeepSeek 模型名配合 `chat` 时退出码为 1，报 `wire_api = "chat" is no longer supported`；改用 `responses` 时退出码为 0。该协议约束也与已核实的 [官方 WireApi 源码](https://github.com/openai/codex/blob/b0659c53865dd48b0cd69c454368cea3980017cc/codex-rs/model-provider-info/src/lib.rs#L91)一致。

实际可用仍要求中转为该模型提供兼容的 `/v1/responses`、流式事件及工具调用；模型列表中出现名称不代表这些能力已经验证。只有 Chat Completions 的上游需要 Responses 协议适配，不能通过改 `wire_api` 实现。

本轮进一步使用同一官方 CLI、隔离目录与当前真实配置写入器进行了 localhost mock 验证：非 GPT 模型 ID 的 Responses 流式文本、HTTP 400 错误处理、应用层取消三项通过；工具调用返回 `function_call_output`，但命令被本机执行策略阻断，完整工具执行断言未通过。取消后 HTTP 连接没有立即关闭。当前模板还会发送 `reasoning.effort=xhigh` 与 `summary=auto`，客户端对未知模型使用 fallback metadata；生产渠道是否支持这些字段尚未验证。完整证据和限制见 [Codex 隔离验证报告](../artifacts/codex-non-gpt-client-audit-report.md)，不能将该报告视为真实星芒推理或 Desktop UI 验收。

本轮 v2 全 App 浏览器测试 78/78 通过，覆盖本轮界面接入及页面按需加载后的回归；定向单元测试验证筛选与保存边界。这些结果与真实非 GPT 上游验收分开记录。WorkBuddy、Claude Desktop 和 OpenCode 的首页入口及各自协议见 [外部客户端配置](EXTERNAL-CLIENT-CONFIG.md)。

## 一次性上下文配置迁移

包含本次修复的版本首次启动时，在恢复账号和显示主界面前，检查有效 Codex 目录下的 `config.toml` 和各份账号来源配置快照，删除根级、且值仍是旧模板所写的 `model_context_window = 1000000`、`model_auto_compact_token_limit = 900000`。用户自己设成其他值的保留（#834 F04），其余配置值保留，不修改认证文件；有改动的文件沿用备份和事务回滚机制，避免账号切换后恢复旧限制。

检查成功（包括文件不存在或没有这两个字段）后，在工具箱用户数据目录的 `migrations/` 中按 Codex 目录记录固定迁移标记。以后启动和版本升级不再检查该目录；用户随后自行添加的字段会保留。读取、解析或写入失败会记录日志，不阻止启动，也不标记完成，下次启动重试。自定义 `CODEX_HOME` 与开发环境隔离目录分别记录。

## 本次实现文件

| 源码 | 改动 |
| --- | --- |
| `src/renderer-v2/features/tools/Home.tsx`、`src/renderer-v2/App.tsx` | 默认 v2 首页 Codex 工具行的“非 GPT 模型”入口，打开共享配置面板并启用对应筛选。 |
| `src/renderer-v2/features/tools/model-filter.ts` | 按名称筛选模型；要求先检测并显式选择，拒绝用不符合筛选的旧选择保存。 |
| `src/renderer-v2/features/tools/ConfigDialog.tsx` | 模型筛选；保存弹窗展示两种动作；重置范围确认；所有来源透传保存方式；保留预览、错误重试、忙碌锁和取消草稿行为。 |
| `src/renderer-v2/app.css` | 两个操作按钮分行展示标题与说明，适配明暗主题及长文本。 |
| `src/renderer-v2/features/tools/api.ts` | 官方账号和自动密钥调用传递 `mode`。 |
| `electron/ipc-contract.ts`、`electron/preload.ts`、`electron/ipc.ts` | 扩展并校验可选保存模式，旧调用继续默认 `merge`。 |
| `electron/system-service.ts` | 官方切换向配置写入层传递保存方式。 |
| `electron/config-files.ts` | 保存所选模型并保持 Responses 协议；官方来源支持备份后重置；同步重置官方快照；显式星芒重置跳过旧 relay 快照解析。 |
| `electron/account-cli-provisioner.ts` | 自动密钥使用指定保存方式，配置仅写一次。 |
| 对应主进程测试及 `src/renderer-v2/testing/app-check.mjs` | 验证快照/登录/历史保留、备份与回滚、IPC兼容、所有密钥来源的模式传递、取消和失败重试、明暗主题及焦点。 |
