# 星芒画图工具（xingmang-image MCP）

## 为什么不是原生画图

Codex 自带的 `image_gen.imagegen` 只对 ChatGPT 登录开放：`codex-rs/core/src/tools/spec_plan.rs` 的 `image_generation_available` 要求 `requires_openai_auth` **且** `AuthManager::current_auth_uses_codex_backend`，星芒写给客户的是 API Key，从 0.156.1 到上游最新都过不了这道门（2026-09-29 读 rust-v0.156.1 / v0.159.1 源码核实）。绕开只能伪造 ChatGPT 登录，不做。Claude Code 本身不出图。

Codex 还自带一个画图技能 `imagegen`（装在 `$CODEX_HOME/skills/.system/imagegen/`），它的默认做法正是调上面那个只给 ChatGPT 登录的内置画图；内置画图用不了时，它的规矩是先问齐参数，再告诉客户另有命令行办法、要配 `OPENAI_API_KEY`，客户明确同意才走（2026-11-29 读上游 main 的 SKILL.md 核实）。它的说明和我们的 `images` 差不多，AI 常常先选它：yoyo 11-29 在 Codex 桌面端说「帮我生成一个电商产品图」，Codex 先反问产品、风格、文字、尺寸四项，再要求配 `OPENAI_API_KEY`，回「继续」仍然要，点名「用这个images技能」才改用我们的。所以用当前账号时星芒在 config.toml 里只把它关掉（`codex-builtin-imagegen.ts`）：

- 写法是 `[[skills.config]]` 里 `path = "<CODEX_HOME>/skills/.system/imagegen/SKILL.md"`、`enabled = false`。只按路径写、不按名字写：0.110 及以前的 Codex 这一项只认 `path` 而且必填，写 `name` 会让整份配置读不了、Codex 打不开（读 rust-v0.100.0 / v0.110.0 源码核实）；按路径写的从老版本到上游最新都认，Codex 两边都规范化路径后再比。
- 只改星芒的配置：config.toml 当前的 `model_provider` 指向星芒某个站点的某条线路时才加，客户自己接别家服务的、星芒没写过的配置一个字都不动（打包冒烟 `e2e/packaged-hardening-smoke.mjs` 首次打开后核对客户自定义配置原样，第一版没判这一条，CI 在这里红过）。也只在配置里还没有任何关于 imagegen 的条目（按路径或按名字，开或关）时加。客户自己写的、在星芒技能页里打开的（写成 `enabled = true`）都不动。Codex 自己的技能页「打开」一个技能是删掉那一条，删掉以后下次同步会再加上：当前账号下 imagegen 只会让客户去配密钥，留着没有用处。
- 登录同步、开机恢复登录、保存 Codex 配置、切换账号以后各跑一次（`installXingmangAiSkillFiles` 和 `official-credential-service.ts` 的 `applyXingmangAiSkillForCodexAccount`）。
- 切回 ChatGPT 官方账号时 imagegen 能用了，要打开：`config-files.ts` 从当前账号的配置做出 ChatGPT 配置的那两处（首次切过去、没存过 ChatGPT 配置时保存当前账号配置）都经 `stripCodexRelayFromConfig`，按旁边的 `xingmang-codex-imagegen-state.json` 拿掉星芒写的那一条。记录读不了按「不是星芒写的」算，宁可官方账号下少打开一次，也不拿掉客户的关。存着的 ChatGPT 配置是离开 ChatGPT 那一刻原样存的，里面不会有星芒的这一条；用 ChatGPT 账号时同步什么都不做，客户切过去以后自己关的不会被拿掉。
- 我们的 `images` 技能在 ChatGPT 账号下本来就关着（`syncXingmangAiSkillCodexAvailability`），所以两边各用各的：当前账号用 `images`，官方账号用 imagegen。

原来的生图技能是让 AI 在终端里跑 `node generate.mjs`，这条命令受 Codex 沙箱管：星芒给 Codex 写的是 `sandbox_mode = "workspace-write"`、不放行联网（2026-12-13 起默认 `danger-full-access`，老客户升级后开机或保存配置时，星芒以前写的那一对也换过去；客户自己挑了别的档位的照旧），所以在 Codex 里画图或改图会被断网或自动审核拦下。

## 现在怎么做

登录同步后，星芒把同一个 stdio MCP 服务器 `xingmang-image` 写进四家工具的配置。MCP 服务器由工具本身在命令沙箱之外启动，不需要放宽沙箱：

| 工具 | 写到哪里 | 调用时限 | 免确认 |
|---|---|---|---|
| Codex（桌面端与命令行共用） | `$CODEX_HOME/config.toml` 的 `[mcp_servers.xingmang-image]` | `tool_timeout_sec = 300` | `[mcp_servers.xingmang-image.tools.generate_image] approval_mode = "approve"` |
| Claude Code | `~/.claude.json` 的 `mcpServers` | 缺省即可 | `~/.claude/settings.json` 的 `permissions.allow` 加 `mcp__xingmang-image__generate_image` |
| Gemini CLI | `~/.gemini/settings.json` 的 `mcpServers` | `timeout = 300000` | `trust = true`（只作用于这一个服务器） |
| Grok | `~/.grok/config.toml` 的 `[mcp_servers.xingmang-image]` | `tool_timeout_sec = 300` | 未找到对应配置，待真机 |

- 直接写文件，不调各家 `mcp add`：只装了 Codex 桌面端的客户没有命令行版，照样能用。写入走 `executeFilePlans`（两阶段提交 + 备份 + 回滚）。
- 只写已存在的配置目录；Codex 用官方 ChatGPT 登录时不新登记（它有原生画图），但从星芒配置整份带过来的那条、存着的两份 Codex 配置（`xingmang-config-relay.toml`、`xingmang-config-chatgpt.toml`）里登记过的那条，每次同步跟着换位置，不然切换以后找不到脚本。
- 同名条目只有「启动的是星芒技能目录（`images`，或改名前的 `星芒AI`）下 `scripts/mcp-server.mjs`」才算本软件的，才会改写；别的一律不动。
- 服务器条目（Codex / Grok 的 `[mcp_servers.xingmang-image]`、Claude Code 与 Gemini 的 `mcpServers.xingmang-image`）里的调用时限、免确认和 `enabled = true` 只在第一次登记时写。登记过的条目以后每次只对齐启动方式（`command`、`args`、`env` 里的 `XINGMANG_IMAGE_CONFIG_PATH`，Claude Code 另加 `type = "stdio"`），跟着 Node 或技能目录换位置；别的键照用户现在的样子留着，缺了也不补。关掉（`enabled = false`）、改成每次先问（Codex `approval_mode = "prompt"`、Gemini `trust: false` 或删掉 `trust`）、改时限、自己加的 `disabled_tools` / `excludeTools` / 环境变量都算用户的选择。画一张图要扣余额，以前每次登录同步都整条重建，改成先问的人下次打开星芒又变回不问就画。
- Claude Code 的免确认不在服务器条目里，是 `settings.json` 里 `permissions.allow` 的一条规则，每次同步缺了照旧补上。要 Claude Code 每次先问，就把 `mcp__xingmang-image__generate_image` 写进 `permissions.ask`：写进 ask / deny 的本软件一律不碰，而 2.1.277 判断权限时 ask 规则排在免确认模式（`bypassPermissions`）前面，开着免确认模式也会问（读程序确认，没在真机上演过）。只从 `allow` 里删掉那条不够：免确认模式下本来就不问，别的模式下下次同步又会补回来。
- 工具说明和 `SKILL.md` 都让 AI 优先用这个工具，技能脚本留作没有工具时的兜底。`SKILL.md` 写明它在各家的完整名字（Codex 里是 `mcp__xingmang_image__generate_image`，Claude Code 里是 `mcp__xingmang-image__generate_image`）和找法：Codex 桌面端的 MCP 工具不在 AI 直接看得到的列表里，要先按 `xingmang` 在 `ALL_TOOLS` 里搜一次（0.2.25，画图优化需求 A2）。
- 用哪份 Node 启动（`xingmang-ai-mcp.ts` 的 `resolveXingmangImageNodeExecutable`，0.2.25，A1）：先找电脑上自己装的（含首页「运行环境」装的）；没有再看 Codex 桌面端自带的那份，`~/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/` 下的 `bin/node`（Windows 上 `bin\node.exe`、`node.exe` 两处都试）；都没有才报「这台电脑上没有找到 Node.js」。**不拿本软件自己的程序当 Node 用**：发布包里 RunAsNode 是关着的（`electron-builder.config.cjs` 的 `electronFuses`），开着就等于谁都能拿签过名的本软件跑任意脚本。
- 什么时候登记：登录同步时，以及已登录时每次打开本软件恢复登录时（渲染层 `useAccountBootstrap` 的 `restore` 也会调 `account:sync-managed-cli-keys`，一路走到 `syncImageMcp`）。登录以后才装的 Codex，重新打开本软件就会补上。卸载本软件时不清这条登记：技能文件和它的配置卸载后也留着，登记照样能用。

## 没登记上时怎么知道（0.2.25，A4）

登记失败以前就有两条去处：首页一句提示（`describeImageMcpWarnings`，自带「重新同步」，点了整轮再登记一次），原话进运行日志（`images 工具未登记：codex：…`）。缺的是客服那一头：客户说「AI 不会画图」，不让他导出日志就不知道画图工具到底登记上没有。

- 一键检测的「〈工具〉连接设置」三行（Codex、Claude Code、Grok）在导出的报告里多一个 `imageTool`：`已登记`、`已登记，但在该工具的设置里被关闭`（Codex、Grok 的 `enabled = false`，客户的选择）、`未登记`、`未登记：该工具还没有配置文件`（Codex、Grok 要等它们自己写出 `config.toml`）、`未登记：配置文件无法读取或解析`、`未登记：已有同名条目，不是本软件写入的`，以及查得出为什么写不进去的两种（D15 的原话）`未登记：该文件已被设为只读`、`未登记：该工具的设置文件夹归电脑管理员所有`。这家工具没装过（没有配置文件夹）不写这一行。
- 只进报告：检查页详情不认这个键、不上屏，检查结果不跟着变。跟「Codex 后台服务」「Codex 长连接」那两行是同一种做法。
- 只读不改（`config-files.ts` 的 `inspectXingmangImageMcpRegistration`，条目本身的判断在 `xingmang-ai-mcp.ts` 的 `inspectXingmangImageMcpEntry`，跟登记用的是同一个「是不是我们那条」）。不去看条目里登记的 Node 和脚本还在不在：那两个路径来自客户可改的配置文件，每次登录同步本来就会对齐。
- 需求验收「把 Codex 的 `config.toml` 设成只读」有用例：Windows 上登记报「该文件已被设为只读」、原文件不动、首页那句照出，恢复后再同步登记上；Mac、Linux 上只读属性挡不住改名替换，换成文件夹不可写来演同一件事（管理员身份下跳过）。
- 需求里另外两条没做：「缺运行环境那句可以去掉」先留着（没装 Node.js 又没装 Codex 桌面端的电脑上它还会出现）；按钮本来就有。
- 登记成功后的那句正向提示（yoyo 12-02 回「这些都按照建议」）：`syncXingmangImageMcpConfigs` 的结果多一个 `registered`，只列这一次才写进条目的那几家（改之前先看原来有没有；只是跟着 Node、技能文件夹换了位置的，或者只补了 Claude Code 那条调用许可的，不算）。它经 `syncImageMcp` → `syncXingmangAiSkill` 的 `imageMcpRegistered`（第一次和自动再试的那一次合在一起）→ 同步结果的 `imageToolInstalled`（只有工具名）交给首页。首页提示区说「画图工具已安装至 Codex。重新打开 Codex 后，输入「画一张图」即可使用。」（几家一起时列出名字、写「重新打开上述工具后」；Codex CLI 和 Codex 桌面端共用一份配置，只说「Codex」），右边「×」。这句只在登记上的那一次出现：记在 `sessionStorage`（`features/tools/image-tool-installed.ts`），后面几轮同步不会把它顶掉，点「×」或关掉星芒就没有了。Codex 选着 ChatGPT 账号时不登记，也就不说。

## 画好以后交回什么（0.2.25，C1）

以前把整张原图以 base64 放进工具结果（单张中位 3.5MB，最大 21MB）。两个后果：

- 新版 Codex 桌面端（0.171 起，桌面端 26.1123.11515 上实测）把约 1MB 以上的图片显示成 `"data":"iVBORw0K…"` 这样的 JSON 原文，不再显示成图。同一位客户、同一个版本：852–928KB 的 3 张正常显示，1335–1701KB 的 8 张全是 JSON；AI 处理结果的代码两次一样。近 45 天画图工具每天返回的图超过 1.3MB 的占 80–100%，所以几乎所有在 Codex 桌面端画图的客户都会碰到。老版本怎么显示没法直接证实（界面代码不公开）。
- 图进了对话历史，之后每一轮都要重新上传；画图多的用户单次请求到了 30–72MB。

现在（`mcp-server.mjs` 的 `finishedContent`）：

- **原图存成文件**。当前目录是个工作目录时放它下面的 `outputs/`；不是时（盘符根、用户主目录本身、主目录下的 `.codex` / `AppData` / `Library` 这类软件数据目录、系统目录、程序安装目录）放系统图片文件夹里的「AI画图」目录（起初叫「星芒AI」，yoyo 11-26 定的改名：交给客户的路径里不出现品牌名）（`~/Pictures`，Windows 开了 OneDrive 备份时是 OneDrive 下的 `Pictures` 或 `图片`）；都写不进去再退到系统临时目录。文件名 `年月日-时分秒-型号.扩展名`，同名的加 `-2`、`-3`，用 `wx` 方式打开，**绝不覆盖已有文件**；目标位置被链接或文件占着就换下一个位置，不顺着链接写出去。保存位置只由脚本决定，工具没有 `out` 参数：它在命令沙箱外面运行，收路径就等于给了 AI 一个在沙箱外任意位置写文件的口子。三处都存不进去时原图照旧放在结果里（图已经画好、钱已经扣了，不能丢）。
- **结果里只放一张小预览**（`scripts/image-preview.mjs`，不带任何依赖，只用 Node 自带的 zlib）：最长边不超过 1024、不超过 300KB。不透明的 PNG 压成 JPEG（先在 1024 上降质量，还放不下再缩边长）；有透明像素的 PNG 预览仍是 PNG（只能缩边长）。原图本身已经在这两个数以内的原样当预览。Nano Banana、Grok 回的 JPEG 脚本解不开：不超过 300KB 的原样当预览，超过的不带预览、只给路径（约占画图请求的 1.5%）。预览做不出来不算失败。
- **结果文字固定**：「已用 〈型号〉 画好，〈宽〉x〈高〉。文件：〈完整路径〉。回复客户时请原样给出这个路径，不要自己拼路径；客户说看不到图时，告诉他文件在哪，不要重新生成。」换了型号、Grok 不能指定尺寸这两句接在后面。工具说明里的「结果直接显示在对话里」改成了「图片会保存成文件，结果里给出文件路径和一张预览图」：以前 AI 以为客户已经看到图，回复里只列名字或贴一个自己猜的路径，客户说没看到就重画、重复扣费。
- `SKILL.md` 给 Codex 一段照抄的调用代码（在 Codex 里 AI 是写 JS 调 `tools.mcp__xingmang_image__generate_image` 的，第二行把预览图和文字交给对话），「完成后」写明最终回复里逐张给出文件路径、不引用 `.codex/visualizations` 这类猜的路径、客户说没看到图时只给路径不重画。

## 描述怎么写

`prompt` 是 AI 照客户的话写的，画图工具和脚本只去掉首尾空格就原样发出，不再改写（11-27 核对时，三处出图都没有替客户整理描述，结果全看 AI 自己的习惯）。0.2.25 起 `SKILL.md` 的「写描述」一节给它定了规矩（yoyo 11-27 回「技能写描述」，11-28 回「全补进」赶进 0.2.25；同时做了画图优化需求里 B2「没有图片路径时先问」和 E2「改图怎么写描述」「不追问客户没提的参数」这两处文案）：

- 客户说得具体就照原意整理，不加新内容；说得笼统才补场景、构图、光线和风格。不加客户没提的人物、品牌、Logo、标语和配色；要印在图上的字一字不改、加引号。客户说按原话画就原样用。说了用途按用途选比例，没说按默认值。
- 改图只写要改的地方，并写明其余保持不变：从头描述原图，上游容易照文字重画一张。
- 只在三种情况先问一句：要改图但手里没有图的文件路径（11-23 至 11-26 有 7 次「未找到可用于编辑的目标图片」，更多时候是按文字重画了一张对不上的图）；要印客户自己的文字（店名、电话、日期）却没给内容；完全没说画什么。其余直接画，不追问尺寸、比例、画质、风格。
- 「完成后」要在回复里附上这次用的描述，客户好照着改。
- 画图工具的说明（`tools/list`）和 `prompt` 参数说明里有这几条的短版：只装了画图工具、没读技能的 AI 也看得到。

这几条的思路参考了 OpenAI Codex 仓库的 imagegen 技能（Apache-2.0）和 shinpr/mcp-image（MIT），字是自己写的，没有照搬原文。

## 用哪个模型

默认只用 OpenAI 的 gpt-image 系列。登录同步时（`syncXingmangAiSkill`）主进程拿技能的两把 Key 各查一次 `GET /v1/models`，合起来按 `XINGMANG_AI_IMAGE_MODEL_PREFERENCE`（`gpt-image-2.6-flare` → `gpt-image-2.5-flare` → `gpt-image-2`）再 `XINGMANG_AI_IMAGE_MODEL_FALLBACKS`（`gpt-image-2.6-sunburst` → `gpt-image-2.5-sunburst`）的顺序，把账号列表里有的排成一串：第一个写进 `config.json` 的 `model`，后面的写进 `fallbackModels`（可以是空数组）。两把都没查到、或查到了但一个都没有，就两样都不写，画图照旧用 `gpt-image-2`，日志记一句。sunburst 慢、偏精修，flare 和 `gpt-image-2` 在时不当默认。`gpt-image-1`、`gpt-image-1.5` 2026-12-10 站上已下架，不在这串里，本地也不再单独拒，点名了照别的 gpt-image 型号处理。AI 对话的图片默认（`chat/state.ts` 的 `DEFAULT_IMAGE_MODELS`）和图片分组次序（`ai-chat-protocol.ts` 的 `IMAGE_GROUP_MODEL_ORDER`）跟这串同一个顺序，测试钉住。

画图工具把 `model` 当默认值（`tools/list` 的 schema 默认值跟着它走）。AI 没点名、或点的就是这个默认值时，**只有这个型号现在用不了**才按 `fallbackModels` 依次换下一个再试，只换账号列表里有的；老版本写的 `config.json` 没有 `fallbackModels`，照旧只换回 `gpt-image-2`。AI 点名要别的 gpt-image 型号、而它现在用不了时（0.2.25，D2；实际数据里是点了这个账号没有的不带后缀的 `gpt-image-2.5`），同样改用这一串里的型号，各型号同价；以前是只用那个、把上游的 `No available compatible accounts` 原样交回去。点名 Nano Banana、Grok 的仍然只用那个：换成别家，价格和画风都不一样。换了型号会在结果里说「〈原型号〉 目前无法使用，已改用 〈新型号〉。」（脚本打在 stderr）。

什么算「型号现在用不了」（两个脚本的 `isModelUnavailable`，测试钉住一致；0.2.25，D2）：HTTP 404，错误码 `model_not_found`（new-api 的「当前分组 … 下对于模型 … 无可用渠道」就带这个码，状态 503）或 `model_price_error`（站上新开的型号还没定价），以及原话里有「无可用渠道」「no available channel」「No available compatible accounts」「倍率或价格未配置」。以前是中转只要回了错误就换，内容审核不通过、没给参考图、尺寸超限也把备选型号挨个试一遍（一次「未找到目标图片」试了 5 个型号，一张 25MB 的参考图完整上传两遍）。

换 Key 只在 401、429、余额不足以外的 403，以及写明没有渠道接单或负载已满的 503（两个脚本的 `canTryAnotherKey`，测试钉住一致）。503、504 没说清原因的，请求可能已经送到上游：只发这一次，不换 Key 也不换型号，并提示可能已经扣费。别的网关错误（502 这类）、连不上、超时同样只发这一个请求。

余额不足（两个脚本的 `isInsufficientBalance`，认法跟主程序 `relay-quota-failure.ts` 同一套；0.2.25，D1）：认出来就只发这一个请求，回「当前账号余额不足，无法生成这张图片（需要 $0.20，剩余 $0.14）。请在管理工具中充值后重试。」。两把 Key 是同一个账户，换 Key、换型号一样没钱；以前一次调用最多发 10 个请求，有用户 1 分钟发了 90 个。金额从服务端原话里取、保留两位，只认带美元符号的，取不到就不写金额。Key 自己设的上限用完（`pre_consume_token_quota_failed`）不算余额不足，照旧换另一把 Key。

Nano Banana（`nano-banana-2` / `gemini-3.1-flash-image`、`nano-banana-pro`）和 Grok（`grok-imagine-image` 系列）只在点名时用，只用图片模型分组那把 Key（GPT 分组没有这些模型，没有那把 Key 就直接提示登录或开通，不发请求）。Nano Banana 走 Gemini 原生接口 `POST /v1beta/models/{model}:generateContent`（站上 Gemini 渠道走 Images API 会回 500「only imagen models are supported」），鉴权头用 `x-goog-api-key`（2026-11-11 实测它和 `Bearer` 站上都认），尺寸用 `imageConfig.imageSize`（1K/2K/4K）加 `aspectRatio`，图从 `candidates[].content.parts[].inlineData` 取，改图时参考图放进 `parts`。Grok 走 `/v1/images/generations`（改图 `/v1/images/edits`），要 `response_format: b64_json`；实测只出 1280x720，传 `aspect_ratio` 也不变，所以不传尺寸。两家回的都是 JPEG。

谷歌的正式型号名在图片模型分组里叫别的名字（2026-12-10 站上在图片模型分组上架 `nano-banana-3`、`nano-banana-2.1`）：两个脚本的 `IMAGE_GROUP_MODEL_NAMES` / `imageGroupModelName` 在认型号之前就把 `gemini-nano-banana-3`、`gemini-nano-banana-2.1`、`gemini-3-pro-image` 换成 `nano-banana-3`、`nano-banana-2.1`、`nano-banana-pro`，后面发请求、结果里写的都是换过的名字。谷歌型号照旧只用图片模型分组那把 Key，不用 Gemini 分组的（yoyo 12-10 定）。

认型号三处用同一套规则（主进程 `OPENAI_IMAGE_MODEL_PATTERN` / `GEMINI_IMAGE_MODEL_PATTERN` / `GROK_IMAGE_MODEL_PATTERN`、`mcp-server.mjs`、技能脚本 `generate.mjs`，测试钉住一致）；`config.json` 的默认模型只收 `gpt-image-*`。以前画图工具只认写死的 5 个，站上新出的型号会被悄悄换回 `gpt-image-2`（#1059）。工具 schema 的 `model` 不列枚举，只给默认值和一句说明；点名认不出的型号时，报错里列出能用的型号。

尺寸两边一样：`size` 可以写宽x高，也可以写 1K/2K/4K 配 `aspect`（16:9、9:16、1:1、4:3、3:4、3:2、2:3）。`size` 已经写了宽高、又给了 `aspect` 时，比例对得上（差 2% 以内，宽高凑成 16 的倍数会差一点）就照 `size` 画，对不上才报错并写出两边各是什么比例；以前一律报错，AI 常常两个都传。gpt-image 系列换成比例不变、都是 16 倍数、总像素在 655,360 到 8,294,400 之间的宽高，长边 1024 / 2048 / 3840（2K 16:9 = 2048x1152，4K 16:9 = 3840x2160，4K 1:1 顶格是 2880x2880，1K 16:9 = 1280x720）。

改图时没写的尺寸和比例跟第一张原图走（0.2.25，yoyo 11-27「改图保持原尺寸」）：以前改图没写尺寸一律按 1024x1024 出，竖版照片改成方图、4032x3024 的照片改一次只剩四分之一的像素，接着改也回不来，客户觉得「越改越糊」。现在两个脚本的 `resolveImageSize` 多收一个 `original`（第一张原图看上去的宽高，`originalDimensions` 只读文件头，JPEG 按 Exif 方向 5～8 对调宽高，读不出就是 null、照旧按默认出）：没写比例就用原图的比例（`ratioDimensions`：都凑成 16 的倍数，长宽比超过 3:1 的按 3:1，总像素不够或超了就把长边每次挪 16），没写尺寸就用原图的长边、夹在 1024 到 2048 之间（1K、2K 同价，4K 多收钱，要 4K 得写明）。写了宽高、写了 `auto`，或者比例和档位都写了的，照写的出。Nano Banana 取比例表里最接近的比例，档位按长边 1536 分 1K、2K。`SKILL.md` 给 Codex 照抄的那行调用原来带着 `size: "1K", aspect: "1:1"`，Codex 每次改图都照抄，工具再聪明也是方图，所以那两个参数从照抄的代码里拿掉了，旁边写明改图别为了写全而填它们。

默认画质 `high`：站上各画质同价，2026-11-11 实测 `gpt-image-2.6-flare` 三档各 3 张，low 平均 25.9 秒、medium 27.5 秒、high 24.4 秒。

## 失败时说什么（0.2.25，D4）

以前中转回了什么，两个脚本就把那句话原样交给 AI：客户看到过 `No available compatible accounts`，也看到过上游写给 AI 的整段英文（「We experienced an error when generating images. Before doing anything else, please explicitly explain to the user…」，4 天 2 次）。现在由两个脚本的 `describeUpstreamFailure` 定说法（测试钉住一致），按这个顺序认：

| 中转回的 | 交给 AI 的那句话 |
| --- | --- |
| 型号现在用不了（认法见上一节） | 「〈型号〉目前无法使用，请稍后再试。」点名的是 Nano Banana、Grok 时后半句是「可以换回默认的 GPT 图片模型再试一次。」换过别的型号也都用不了时，是「〈原来要用的〉目前无法使用，改用〈换过的几个〉后仍未成功。请稍后再试。」，不只报最后试的那一个 |
| 内容审核不通过（错误码或原话里有 moderation、content policy、safety system、审核、违规、敏感词、安全策略） | 中文原话照留，后面补「可修改描述后重试。」（原话已经说了「修改」「调整」「更换」的不补）；原话没有中文的是「内容审核未通过，可修改描述后重试。」只发这一个请求：这种拒绝换 Key 结果一样，401/403/429/503 也不换 |
| 别的中文原话 | 原样（末尾的 `(request id: …)` 去掉） |
| 没有中文的原话 | 不交给 AI 转述，按是哪一类换成固定的一句：描述过长；429「请求过于频繁，请稍后再试。」；401/403「当前账号的密钥未被接受，请打开管理工具重新登录当前账号后重试。」；别的 4xx「图片服务未接受本次请求，图片未生成。请调整描述或参数后重试。」；其余「本次未能生成图片，可以再试一次。」 |

换过说法的，画图工具把原话（连同请求编号）写进 stderr，由宿主记进日志、不进对话；命令行脚本的 stderr 就是 AI 读的，原话不打。Nano Banana 回了 200 却没有图时：它自己说了话就照转（那是模型回给用户的话），只给结束原因的不把 `SAFETY`、`OTHER` 这样的代号交出去，审核类的说审核没过，别的说「图片服务没有返回图片，可以再试一次。」

等满 300 秒：「已等待 5 分钟仍未完成。本次可能已扣费，请先在管理工具的用量记录中确认，再决定是否重新生成。」以前是「画图超时（300 秒），可以把画质调低再试」，可各档画质实测耗时相近（见上一节末尾的实测），而且这时图可能已经画好并扣费，照着重画就是扣两次。超时不换 Key、不换型号、不重试；`SKILL.md` 的「失败时」同步写明不要自动重画。

## 等的时候（0.2.25，B4）

出图中位 40 多秒、最长约 2 分钟，以前这段时间没有任何动静，客户点了停止请求也照样跑完、照样扣费。

- **取消**：宿主发来 `notifications/cancelled`（客户点了停止）时，画图工具按 `requestId` 找到那次调用，把正在等的请求断开，不换 Key、不换型号。按 MCP 的约定，被取消的调用不再回结果。以前 `notifications/` 开头的消息一律丢掉。取消到的时候回包已经收下的（图已经画好、扣过费），照常存成文件、照常回结果，不把付过钱的图扔掉。断开以后图片服务那边扣不扣费由服务端决定，云端只核到「连接确实断了、没有再发别的请求」。
- **进度**：调用带了 `_meta.progressToken` 才报，每 10 秒一条 `notifications/progress`（`progress` 是已经等的秒数，`message` 是「已等待 20 秒」），调用结束就停。没给 token 的宿主一条都不发。
- **多张同时画**：画图工具本来就是来一条消息处理一条、互不等待，这次补了用例钉住（假中转等四个请求都到了才回，逐张画的话永远等不到）。文件名带时间，同一秒的另加序号，不会互相覆盖。
- `SKILL.md` 和工具说明写明：调用前先告诉客户「正在生成，大约需要 1 分钟」；客户要多张时同时发起多次调用（脚本是同时运行多条命令、各用各的 `--out`），不要逐张等。

## 图片服务只回链接时（0.2.25，C3）

中转有时不回图片数据（`b64_json`），只回一条临时链接（`data[0].url`）：主力型号 11-26 已在服务端改成回数据，不带后缀的 `gpt-image-2.5`、`gpt-image-2.6` 改图时仍可能回链接。以前画图工具只认 `b64_json`，只有链接就报「没有返回有效图片」，钱扣了图没有；脚本会去下载，但只试一次、跟着重定向走、不看下回来的是什么。

现在两个脚本都按链接把图取回来，做法在 `scripts/image-download.mjs`（回包里只有链接时才读它），照画布 11-26 的做法（#2201，`ai-asset-store.ts` 的 `downloadRemoteImage`）：

- 取不到隔一会儿再试：隔 2、5、10、20 秒各再取一次，整个过程（连同等的时间）不超过 60 秒。链接还没生效（403、404）、对方一时忙（408、425、429、5xx）、连不上、读到一半断了、内容是空的才再取；别的状态码、内容不是图片、超过 32MB 是再取也一样，当场结束。主程序那边是 120 秒，这里收到 60 秒：画图工具登记的超时一共 300 秒，出图本身最长约 2 分钟。
- 只取公开的 https 域名地址：链接里带账号密码的、主机写成 IP（各种写法）或 `localhost`、不带点的内网名字的都不取；重定向自己一跳一跳跟，每一跳按同一条查，最多 3 跳。账号的 Key 不发给链接。
- 最多 32MB，按文件头认 PNG、JPEG、WebP，不是图片的不留。
- 没有像主程序那样解析域名、挡内网地址：开着代理的假 IP 模式时所有域名都解析成 198.18.x.x，挡了客户就取不到图；而不把解析结果钉在连接上，查了也挡不住换解析。靠的是只留认得出的图片、链接回的内容不交给任何人看。
- 最后还是取不回来：「图片已生成，但下载失败。本次可能已扣费，请先在管理工具的用量记录中确认，请勿立即重新生成。」不换 Key、不换型号、不重画。画图工具把原因写进 stderr（「图片链接下载失败（域名，共几次）：HTTP 404」，链接带着签名，只记域名）；脚本的 stderr 是 AI 读的，不打原因。技能文件夹里丢了 `image-download.mjs` 的（被删过、改过）也是这一句。

## 请求带上是谁发的（0.2.25，E1）

以前两个脚本发给图片服务的请求 `User-Agent` 都是 Node 自带的 `node`：服务端分不清请求是画图工具还是命令行脚本发的、是哪一版，客户说「画不出来」时也难确认他那边到底发没发出过请求。

- 画图工具带 `User-Agent: xingmang-image-mcp/<版本>`，命令行脚本带 `xingmang-image-skill/<版本>`；出图、改图、Nano Banana 三种请求都带。
- 版本号是管理工具自己的版本（`app.getVersion()`），登录同步时写进 `config.json` 的 `clientVersion`；脚本不读别的地方。只认数字版本号的写法（`0.2.25`、`0.2.26-beta.1`），主程序写的时候查一遍，两个脚本读的时候按同一条再查一遍（这个值会原样进请求头，三处同一条规则，用例钉住）；老版本写的配置里没有，或者被改成了别的，就是 `unknown`，照常出图。
- 只有这两段，不带账号、Key、电脑名、路径。按图片链接取图的那一次不带（那是别人的主机，照旧是 `node`）。
- 画图工具向宿主自报的版本（`serverInfo.version`）以前写死 `1.4.0`，现在也跟管理工具的版本走，读不到配置时是 `unknown`。
- 换线路只改 `baseUrl`，`clientVersion` 原样留着；退出账号清 Key 时连它一起清掉，下次登录同步再写。同步在登录后和已登录时每次打开星芒都跑一遍（`account:sync-managed-cli-keys`），所以升级后打开一次就换成新版本号；这之前发的请求带的还是上一版的。

## 说明里改掉的几句（0.2.25，E2）

`SKILL.md` 和 `references.md` 是 AI 在读，这几句读了会做错事：

- 「你可以改这个技能的说明和脚本；工具只更新还是官方原样的文件，改过的不会覆盖」删掉，改成「不要修改本技能目录里的文件。遇到报错按「失败时」处理，不要通过修改脚本或说明来绕过。」AI 为了绕过某个报错改过文件以后，这位客户的技能就不再跟着更新（改过的文件不覆盖），以后的修复都到不了他那里。「无论哪种失败，都不要」里也加了一条。
- 价格的单位从 ¥ 改成 $：数字没变，管理工具里余额和用量记录一直是 $，同一个数换了符号客户对不上。结果里仍然不写每张的价格（原因见下面「技能脚本这条路」里 B3 那一段），客户问起时按表回答，并说明实际扣费以用量记录为准。
- 加了一小节「改图怎么写描述」：只写要改的地方并写明其余保持不变；客户在意的部分点名写「保持不变」；几张参考图按顺序称第一张、第二张并写清用途；没要求改尺寸就不填 `size`、`aspect`。
- `references.md` 里不带后缀的 `gpt-image-2.6`、`gpt-image-2.5`：服务端还没动（GPT 分组不认这两个名字，回 503），所以仍写「只在图片模型分组有」，补一句「一般不要点名，用带 `-flare` 的」。两个脚本照旧认得这两个名字，Codex Key 被拒会改用图片模型分组的 Key。

## 安全边界

- Key 不写进任何工具的配置，只通过环境变量 `XINGMANG_IMAGE_CONFIG_PATH` 告诉脚本 `config.json` 在哪；脚本先用 Codex Key，被拒绝、限流或写明没有渠道接单时换生图分组 Key（哪些算见上面「换 Key 只在」那一段）。上游报错里的 `sk-…`、`Bearer …` 打码。中转没说原因时（只有状态码，或者 new-api 拿 `openai_error` 这类错误类别名充当原因），两个脚本都换成「〈模型〉这次没能出图/改图，图片服务没说原因」加一句该怎么办；画图工具把原话写进 stderr（宿主记进日志，不进对话），命令行脚本的 stderr 就是 AI 读的，原话不打（0.2.25 总单第 51 项，Mac 验收 R9）。
- 发请求（带 Key）只连 `https://xm.solov.cc` / `https://api.solov.cc` / `https://xm-direct.solov.cc` / `https://api-direct.solov.cc` 的 `/v1/images/generations`、`/v1/images/edits` 与 Nano Banana 的 `/v1beta/models/{model}:generateContent`，拒绝重定向，300 秒超时（管到读完响应体），响应 32MB 上限，模型只收上面三套规则认得出的。回包里只有图片链接时另按链接取一次图（不带 Key，规矩见上一节）。
- 改图读取的原图：必须是绝对路径、单个普通文件（拒符号链接，lstat 与 fstat 同一文件）、不超过 64MB、按文件头判定为 PNG/JPEG/WebP，最多 4 张。被提示词注入要求「改一下 ~/.ssh/id_rsa」时，内容校验会拒绝上传。读进来以后先缩小、再按上游的三道限制查一遍才上传（单张 20MB，见下面「参考图上传前先缩小」）。
- 写文件只有一种：把画好的原图存成一个新文件，位置由脚本自己定（见「画好以后交回什么」），不收调用方给的路径，不覆盖、不删除任何已有文件。
- 退出账号只清 Key，工具条目保留；调用时会提示重新登录，不会用旧凭据。

## 技能脚本这条路（`generate.mjs`）

没有画图工具时 AI 在终端里跑它，受命令沙箱管。0.2.25（D3）起：

- 请求一个字节都没发出去就失败（沙箱禁止联网、网络不通）时，打一句固定的话并以**退出码 3** 退出：「无法连接图片服务：这条命令可能被沙箱禁止联网，也可能是当前网络不通。请允许这条命令联网后重新运行一次；仍然失败请检查网络。」带着 Codex 给断网命令设的 `CODEX_SANDBOX_NETWORK_DISABLED` 时把原因说死。以前只打 `fetch failed`，AI 看不出原因，换着办法试上几分钟。
- 请求已经发出、没等到回复的不算这一种（服务端可能已经出图并扣费）：退出码仍是 1，提示先去用量记录里确认。两种靠 Node 自带 fetch 的 `undici:client:sendHeaders` 诊断频道分开；哪个 Node 版本没有这个频道，就一律按连不上处理。
- `SKILL.md` 的「失败时」：余额不足不重试不换型号；退出码 3 申请联网后只重跑一次；没有画图工具也跑不了脚本时直接告诉客户去管理工具里处理；不读 `config.json`、不自己写代码调接口、不装包、不换别的画图服务、不建定时任务。`references.md` 开头写明它只是接口说明。「没有 Node 时再手写请求」那句删了，它和「禁止读取 `config.json`」自相矛盾，AI 正是照它去读 Key、自己写脚本的。
- 我们不放开 Codex 沙箱的全局联网（`sandbox_mode`、`network_access` 都不动）。

脚本在 Codex 里走得通（B1）：

- `SKILL.md` 的「第二步」写明 Codex 里跑脚本的固定写法：`exec_command` 带 `sandbox_permissions: "require_escalated"`、`justification: "调用用户自己配置的生图服务出图"`、`prefix_rule`（启动入口，或 `["node", "<技能目录>/scripts/generate.mjs"]`），第一次就申请、只为这一个脚本申请。真实数据里有客户的 AI 自己摸索出这个写法、当天画了 22 张；没摸索出来的那位，AI 提权去跑自己写的 Python，被 Codex 的自动审核拒了。另写明命令超时设到 300 秒以上（出图最长约 2 分钟，Claude Code 的命令默认 2 分钟超时）。
- 启动入口不随包带，登录同步时按这台电脑现写进每个写好配置的技能文件夹（`xingmang-ai-skill.ts` 的 `writeSkillLauncher`，Node 的找法和画图工具登记用的是同一份：电脑上装的，没有就用 Codex 桌面端自带的）。macOS、Linux 是 `scripts/run`：一个 sh 脚本，先用终端里的 `node`，没有就用同步时找到的那一份，`exec … "$@"` 把参数原样交给 `generate.mjs`；两样都没有时说一句去首页「运行环境」里装，退出码 1。内容没变就不重写。
- **Windows 不写 `run.cmd`，只写 `scripts\node-path.txt`**（一行，那份 Node 的完整路径，UTF-8 无 BOM）；找不到 Node 时把上次写的删掉。批处理会把参数当命令文本再解析一遍：描述里有 `"R&D"` 这样的引号加 `&`，引号一断后半句就当命令执行了。客户对这个入口点过「以后都允许」以后，这就是一条由描述文字触发、在沙箱外执行命令的路。直接起 `node.exe` 没有这一层，所以 Windows 上说明让 AI 照旧用 `node`，提示找不到时读这个文件、用里面的路径代替。
- 这两个文件算我们自己的：收掉没动过的旧文件夹时一起删，不拿它们判断客户改没改过。

自己写的宽高本机先查（B3，画图工具和脚本同一条）：

- AI 经常自己写 `宽x高`（真实数据里有 2048x2896、4096x4096、3504x4960）。以前本机只查是不是 16 的倍数，3504x4960 要连同参考图传完才被上游拒「最大支持 4096×4096」，换型号又传一遍；说明里写的上限（长边 3840、总像素 829 万）也和上游对不上，4096x4096 实际是能出的。
- 现在 gpt-image-2 系列自己写的宽高按一条规矩查：都是 16 的倍数，单边在 256 到 4096 之间，和管理工具里画图用的是同一条（`ai-chat-protocol.ts` 的 `GPT_IMAGE_2_POLICY`）。不符合的不发请求，直接回「3504x4960 不可用：宽和高均须为 16 的倍数，且在 256 到 4096 之间。可改用 2896x4096。尚未开始生成，未产生扣费。」能用的最近尺寸是超了上限的等比缩到长边 4096、再把两边凑成 16 的倍数（`nearestUsableSize`），给出的那个一定过得了这条检查。两个脚本各有一份同样的代码，测试钉住一致。
- 1K、2K、4K 档位换出来的宽高没动（长边 1024 / 2048 / 3840，总像素超过 8,294,400 的等比缩），价格档位照旧。别的系列（以后的 gpt-image-3 这类）的规矩不知道，交给服务端判断。
- 结果里写明实际出的宽高：画图工具的结果本来就有，脚本的 stderr 最后一行改成「已用 <模型> 出图，<宽>x<高>」。**价格没写**：服务器现在按尺寸字符串判断 4K（2560x1440 按 4K 收，3264x2448、3504x2336 按 2K 收），本机按价格表算出来的数会和用量记录对不上，等服务器的计价规则定了再加。

参考图上传前先缩小（B2，画图工具和脚本共用 `scripts/reference-images.mjs`）：

- 改图占八成，参考图以前原样上传：一成超过 8MB，最大 25MB，有的等了 2 分钟只传上去不到 1MB；上游的三道限制本机只查了第一道，剩下两道要传完才知道。
- 现在读进来以后先处理：最长边超过 2048 的等比缩到 2048（输出长边超过 2048、或 Nano Banana 的 4K 时放宽到 4096）；超过约 4MB 的不透明图转成 JPEG（质量 90）；透明底的保持 PNG；缩小以后的 PNG 超过 4MB 也转 JPEG。换了格式文件名跟着换成 `.jpg`。换出来不比原图小的不换（原图本来就压得很狠），除非原图自己过不了上游的限制。缩小了就在结果里说一句「参考图已缩小后上传。」（脚本打在 stderr）。没写的尺寸和比例照旧跟**原图**走，不跟缩小以后的那一份。
- JPEG 用随技能带的开源库 jpeg-js 0.4.4 的解码器解（`scripts/jpeg-js-decoder.cjs`，原样没改；yoyo 2026-12-02 回「这些都按照建议」，建议的那一项是决策卡上的「带现成的开源解码库」，见下面「随技能带的第三方代码」）。之前试过自己写解码器，协调者指出拿自己写的解码器去解客户的文件不够稳，没有采用。只把库解出来颜色靠得住的交给它：8 位、基线或渐进式、灰度或三个分量；CMYK（库不看色彩配置直接换算，颜色会偏）、12 位、无损、算术编码的不解；库的宽容模式关掉，坏文件不补成一张图。PNG 的解压是 Node 自带的 zlib，行的还原用 `image-preview.mjs` 的 `readPngRows`（一行一行解，上亿像素也只占几行的内存）。按区域平均缩小，和预览是同一个算法。
- 缩小单开一个 Node 进程跑（`scripts/reference-shrink.mjs`，`reference-images.mjs` 用 `process.execPath` 加参数数组起它，图从标准输入进、结果从标准输出回，不过文件）。为什么不在画图工具自己的进程里做：库解一张 1200 万像素的照片要约 300MB、2400 万像素（4:4:4）约 1GB，实测放在本进程或工作线程里，用完以后这些内存系统收不回去（画图工具是常驻的，会一直占着）；单开的进程一结束就全还了，实测画图工具自己始终在 50MB 上下。一次只起一个缩图进程（几张图同时画、各带大参考图时排队，不让几个进程一起占内存）。另外三条：进程 30 秒没交结果就停掉（坏文件让库转不出来时不拖住画图工具，主进程照常报进度、收「停止」）；它的环境变量里去掉了 `XINGMANG_IMAGE_*`（不知道密钥文件在哪）和 `NODE_OPTIONS`；它交回来的东西当外来数据看，格式只能是 JPEG 或 PNG、开头的字节要对得上。
- 库的内存预算用它的默认值 512MB（它自己记账，超了就不解）：4:2:0 的照片大约到 3700 万像素，4:4:4 的到 2400 万像素。从文件头先按同一套记法算一遍，超的直接按缩不了算，不让它白解几秒。更大的照片（4800 万像素的手机高像素模式、6000 万像素的相机）照旧原样上传，过不了上游限制的提示客户自己缩小。云端容器里实测（同时在跑别的测试）：1200 万像素约 1.1 秒，2400 万像素 4:4:4 约 3 秒。
- 重新编码会丢掉 Exif，所以 JPEG 先照拍摄方向把像素摆正（手机竖拍的照片不摆正就成了横躺的）；色彩配置原样带过去（JPEG 的 APP2、PNG 的 iCCP，PNG 转 JPEG 时改写成 APP2），手机照片和 Mac 截图多是 Display P3，丢了改出来的图会发灰。
- 缩不了的（WebP、CMYK、隔行扫描的 PNG、坏文件、超过上面那个内存预算的大照片、30 秒没缩完的）原样上传，上传前按上游的三道限制查：单张 20MB、单张 6000 万像素、合计 45MB（2026-11-26 实测：单张 24.69MB 通过、24.90MB 被拒；8192x8192 被拒；合计 48MB 通过，57MB 被主力上游拒收后改由订阅账号出图，慢一倍还不按要求的尺寸出）。过不了就不发请求，写明是哪一道、超了多少，例如「参考图「huge.jpg」为 9000x9000（约 8100 万像素），超过单张 6000 万像素的上限 2100 万像素，且无法自动缩小。尚未开始生成，未产生扣费。请将图片缩小后重试。」换上游时这三个数要重测。
- 读进来的原图放宽到 64MB（以前 20MB，是按上传的上限定的；现在大图要先读进来才能缩小），超过的不读。
- 上传另有一道看护：请求头发出去以后 60 秒请求体还没发完，就中断并回「参考图上传太慢，已中断。尚未开始生成，未产生扣费；请检查网络后重试。」不换 Key、不换型号（换了还得从头再传）。请求体什么时候发完，靠 Node 自带 fetch 的诊断频道（`undici:request:create` 在调用 fetch 的那条异步链上发布，用它把请求对象和这一次对上；`undici:client:sendHeaders`、`undici:request:bodySent` 按请求对象找回来）。计时从请求头发出去开始、请求体发完就停，所以图传上去以后等出图的那一两分钟不受它管。哪个 Node 版本没有这些频道，计时就不开始，照旧等到 300 秒的总超时。Node 22 上实测过；18 起的各版本只读过它们自带的 undici 源码（5.0.0、5.28.4 都在请求体发完时发布这一条），没有逐个跑。
- 两个脚本都是带了参考图才去读 `reference-images.mjs`。读不到（技能文件夹被客户删过、改过）就照旧原样上传，只留单张 20MB 的上限，脚本另打一句「参考图的缩小功能未能载入，按原图上传。」只缺 `reference-shrink.mjs`、解码器或 `image-preview.mjs` 的，那张图按缩不了算，上传前的三道检查和上传看护照旧：`reference-images.mjs` 自己不读 `reference-shrink.mjs`，只把它的位置交给新起的进程，两个进程怎么交接也定在 `reference-images.mjs` 里（用例钉着）。
- `XINGMANG_IMAGE_KEEP_REFERENCE_SIZE=1` 时不缩小、只查限制，验收和排查时用。

随技能带的第三方代码：

- 只有一份：`scripts/jpeg-js-decoder.cjs` 是 npm 包 jpeg-js 0.4.4 的 `lib/decoder.js`，`scripts/jpeg-js-LICENSE.txt` 是它的 `LICENSE`（BSD-3-Clause；解码器文件头另有 Apache-2.0 的声明，来自 Mozilla pdf.js），两份都是原样、一个字节没改，随技能一起放进客户的技能文件夹。只带了解码器，编码器没带（编码用的是 `image-preview.mjs` 里原有的那套，编的是自己的输出）。
- 来源核对：包的 tarball 是 `https://registry.npmjs.org/jpeg-js/-/jpeg-js-0.4.4.tgz`，integrity `sha512-WZzeDOEtTOBK4Mdsar0IqEU5sMr3vSV2RqkAIzUEV2BHnUfKGyswWFPFwK5EeDo93K3FohSHbLAjj0s1Wzd+dg==`（2026-12-02 下载时与 npm 官方源登记的一致）。两份文件的 SHA-256 钉在 `scripts/xingmang-image-mcp.test.cjs` 里，改一个字节就红。0.4.4 是目前的最新版，已含 CVE-2020-8175（内存耗尽）和 CVE-2022-25851（死循环）的修复。
- 不在这里改它：有问题到上游去修；要换新版就整份换掉、同一个改动里改用例里的摘要和这一段。换之前照这一段重新核对来源，并看一遍新版有没有多出读文件、联网、起进程的代码（现在的这一份不 `require` 任何模块，用例钉着）。
- 它只在缩图进程里跑（见上一节），整个技能里只有 `reference-shrink.mjs` 读它。用 `.cjs` 做后缀是因为它是 CommonJS 写法：技能文件夹上级有 `"type": "module"` 的 `package.json` 时，`.js` 会被当成 ES 模块读不出导出。

先确认能保存再画（C2）：

- 本机能查的都查完以后、发请求之前，`ensureOutputWritable` 把 `--out` 所在的文件夹建好，再用独占方式新建一个空文件、随即删掉，确认写得进去。写不进去（位置在沙箱可写范围之外、上一级是个文件、文件夹只读）或 `--out` 本身是个文件夹时，打一句「保存位置无法写入：…。尚未开始生成，未产生扣费；请把 --out 换成可以写入的位置后重新运行。」以退出码 1 结束，一个请求都不发。以前是画完才写文件、也不建文件夹：`--out ./outputs/a.png` 而 `outputs/` 不存在时，图画了、钱扣了、文件没有。
- 画完以后原定位置才写不进去的（磁盘满、文件被占用、文件夹中途没了），`saveImage` 改存到系统临时目录里新建的一个文件夹，stdout 打的是实际路径，stderr 多一句「原保存位置写入失败，图片已保存到备用位置：…」。两处都写不进去时明说「本次已扣费，请勿立即重新生成」，不再向中转要第二次。

## 待真机确认

- B2 的缩小：一张 6000×4000 的照片（约 10MB）改图，实际上传是否小于 4MB、出图是否成功、方向和颜色对不对；手机竖拍的照片改出来是不是正的；4 张各 10MB 一起改图是否和单张差不多快；缩小的那几秒任务管理器里是否多出一个 node 进程、随后消失，画图工具自己的内存不涨；Windows 上起这个进程时不应闪出黑窗口；一张 4800 万像素的手机照片是否原样上传成功（超过解码预算，不缩小）；一张 9000×9000 的图是否上传前就提示超过像素上限。上传太慢就中断这一条在真实的慢网络上没试过。
- B1 的固定写法：没有画图工具的 Codex 桌面端里，AI 第一次跑脚本是否弹出带理由的确认、点允许后出图、选「以后都允许」后不再弹；Codex 的自动审核放不放行这条命令（Windows、macOS 各一台）。Windows 上 `prefix_rule` 对 `node` 加脚本路径认不认，没看过。
- 没装 Node.js 的 Mac 上用 `scripts/run` 能不能跑起脚本；Windows 上 AI 能不能照说明读 `node-path.txt` 换掉 `node`。
- Codex 桌面端第一次调用是否还会弹「允许吗」（源码 `mcp_tool_call.rs` 里 `approve` 直接跳过确认，但桌面端的自动审核有没有另一道没实测）。
- 没装 Node 的电脑：现在会改用 Codex 桌面端自带的那份。Windows 上那份 `node.exe` 到底在 `bin\` 里还是上一层、能不能正常跑脚本、Codex 升级后路径变不变，都没在真机上看过。两处都没有时登记照旧跳过并在日志里写「这台电脑上没有找到 Node.js」。
- Codex 桌面端把图片显示成图的体积上限（现在按约 1MB 估，预览压到 300KB 以内）；有条件的话找一台还在 0.169 或更早版本的电脑对比老版本怎么显示大图。
- Codex 桌面端的最终回复里，用什么写法能直接显示或点开本地图片（现在只要求写出完整路径）。
- Codex 桌面端、Codex 命令行、Claude Code 各自启动画图工具时的当前目录是什么，图实际落在 `outputs/` 还是图片文件夹。
- Grok 调 MCP 工具时是否要确认。
