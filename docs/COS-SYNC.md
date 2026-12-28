# 安装包自动同步到腾讯云 COS

COS 的主要用途是下载星芒 AI 管理工具。Codex 桌面端和 Claude 桌面端的官方离线包有两个用处：教程站下载页的备用下载；星芒一键安装这两个桌面端时先从这里下（yoyo 2026-10-10 定），读不到、对不上、太慢就照旧走原来的路，见下文「星芒客户端怎么用这两份清单」。Codex 官方插件目录也放在这个桶里，只给星芒用：替 Codex 下第一份插件目录时先从这里下（yoyo 2026-10-13 定），见下文「Codex 插件目录」。Windows 版 Grok CLI（xAI 签名的 `grok.exe`）和 Mac 版 OpenCode 桌面端（官方 `.app.tar.gz`）同样只给星芒用：一键安装时先从这里下（yoyo 2026-10-14 定），见下文「Grok CLI（Windows）」「OpenCode 桌面端（Mac）」。Antigravity 命令行（谷歌签名的 `agy`，Windows 和 Mac 都有）也只给星芒用，一键安装时先从这里下（2026-11-23 起，yoyo 选了「两个一起做」），见下文「Antigravity 命令行（agy）」。Antigravity 桌面端（谷歌签名的 Windows 安装包和 Mac 的 `Antigravity.app`）同样只给星芒用，一键安装时先从这里下（0.2.25 复查定），见下文「Antigravity 桌面端」。

教程可见名称使用「Codex 桌面端」，OpenAI 官方包的内部 `chatgpt` 目录、文件名和产品清单标识保持兼容。

这份配置把三个产品的文件保存到同一个下载桶。开关默认关闭，配置完成后再开启。

当前目标：`xingmang-downloads-1342302199`，地域 `ap-shanghai`。客户用 COS 默认 HTTPS 地址下载，上传凭据只在 GitHub Actions 中使用。

## 三个产品的同步流程

| 文件来源 | 触发方式 | 下载索引 |
| --- | --- | --- |
| 星芒 AI 管理工具（星芒站那套，教程站 docs-new 读） | `publish-release` 正式发布完成后，显式执行 COS 同步 | `xingmang/latest.json` |
| 星芒 AI 管理工具（历史站那套，0.2.27 起，教程站 docs-sub 读） | 同一次 `publish-release` 里和上面同时跑的 `cos-sync-api` 作业 | `xingmang/api/latest.json` |
| 官方 ChatGPT 桌面备用离线包 | 每 6 小时检查一次；也可手动运行 `sync-chatgpt-official-cos` | `chatgpt/latest.json` |
| 官方 Claude 桌面备用离线包 | 每 6 小时检查一次；也可手动运行 `sync-claude-official-cos` | `xingmang/offline/claude/latest.json` |
| Codex 官方插件目录（只给星芒客户端用） | 每 6 小时检查一次；也可手动运行 `sync-codex-plugins-cos` | `xingmang/offline/codex-plugins/latest.json` |
| Grok CLI Windows 版（只给星芒客户端用） | 每 6 小时检查一次；也可手动运行 `sync-grok-cos` | `xingmang/offline/grok/latest.json` |
| OpenCode 桌面端 Mac 版（2026-12-06 随 OpenCode 下架停了） | 不再同步，工作流和脚本已删；桶里已有的文件原样留着 | `xingmang/offline/opencode/latest.json`（不再有脚本能改） |
| Antigravity 命令行 agy，Windows 和 Mac 版（只给星芒客户端用） | 每 6 小时检查一次；也可手动运行 `sync-antigravity-cli-cos` | `xingmang/offline/antigravity-cli/windows.json`、`xingmang/offline/antigravity-cli/macos.json` |
| Antigravity 桌面端，Windows 和 Mac 版（只给星芒客户端用） | 每 6 小时检查一次；也可手动运行 `sync-antigravity-desktop-cos` | `xingmang/offline/antigravity-desktop/windows.json`、`xingmang/offline/antigravity-desktop/macos.json` |
| Claude 桌面端的 Cowork 工作区、Mac 上的 Claude Code 程序包（只给星芒客户端用） | 每 6 小时检查一次；也可手动运行 `sync-claude-components-cos` | 没有索引：位置由客户端自己装的 Claude 里写的版本和校验值算出 |
| 语音输入用的两个模型文件（只给星芒客户端用） | 只手动运行 `sync-speech-models-cos`，跑成一次就行 | 没有索引：位置、大小、SHA-256 写死在脚本和客户端里 |

星芒用 `GITHUB_TOKEN` 创建 GitHub Release，不能依赖这个事件再触发一个 `release: published` 工作流，所以同步写在 `publish-release` 里，是排在 publish 后面的单独作业 `cos-sync`：publish 作业（`release` 环境批准、`update-feed` 串行）成功后才开始；它挂 `cos-sync` 环境，不多一次批准；和手动导入 `sync-published-manager-cos` 共用 `cos-manager-publish` 并发组，因为两边都会写 `xingmang/latest.json`。2026-10-04 以前同步接在 publish 作业末尾，为什么拆出来见下文「网络不稳时」。

星芒同步本次完整发布产物，包括安装包、Mac 更新 ZIP、blockmap 和 `latest*.yml`。按平台清单校验版本、文件名、大小与 SHA-512，再上传到 `xingmang/releases/<星芒版本>/`。单平台发布时，索引保留其它平台已经发布的下载；同版本补发另一平台会合并条目。同版本同文件名而内容不同的文件不能覆盖。

**历史站那套（0.2.27 起）。** 每版出星芒站、历史站两套包（`docs/RELEASING.md`「两个站，两套包」），两套安装文件同名，所以历史站那套传进另一个目录 `xingmang/api/releases/<星芒版本>/`、写另一份清单 `xingmang/api/latest.json`，规矩和星芒站那份一样（含 `history`），只是不收 Linux（历史站那套不出 Linux）。由 `publish-release` 里单独的 `cos-sync-api` 作业传，和 `cos-sync` 同时跑、各自单独重跑，同一个脚本加 `--site api`；并发组是它自己的 `cos-manager-publish-api`。两份清单互不收对方目录里的文件：教程站 docs-new 只给星芒站那套、docs-sub 只给历史站那套（yoyo 2026-12-04 定两站完全隔离）。手动导入 `sync-published-manager-cos` 从 GitHub 发布页导，发布页上只有星芒站那套，所以它只补星芒站那份；历史站那份传失败了就到那次发布的运行页面单独重跑 `cos-sync-api`。COS 授权本来就是 `xingmang/*`，不用改权限。

`xingmang/latest.json` 另有一个可选的 `history` 字段，记最近 3 个旧版本的安装包（不含 zip、blockmap 和 `latest*.yml`），教程下载页在当前版本被撤回时从这里挑上一版（见「本次范围」）。每次同步新版本时，被替换下来的安装包原样挪进去，不重算也不重传；`history` 里的版本都比当前版本低，和 `files` 一样校验地址、大小和 SHA-256。

官方备用包的定时、默认及 `all` 同步只覆盖 Windows 与 macOS；不再同步 Linux。保留历史 Linux 对象与索引条目的读取兼容，不删除已存文件。星芒管理工具自身的 Linux 构建、发布开关与正常安装路径不受影响。

OpenAI 官方同步的 `all` 模式覆盖：

- Windows x64、ARM64：完整 MSIX 与离线许可；核对产品身份、四段版本、架构、Publisher 和 Windows Authenticode 有效签名。
- Mac Apple Silicon、Intel：读取官方 Sparkle appcast 的主 enclosure，保存完整应用 ZIP。排除增量文件，使用官方清单实际给出的 URL；不拼猜未来 DMG 地址。这些 ZIP 可用于完整应用分发，不能描述成 DMG。

Mac 当前记录官方 HTTPS 来源、格式和完整 SHA-256 校验，没有声称已完成这些平台的应用签名或安装验收。每个平台单独记录自己的来源版本或指纹，不把 Windows 的版本号当成其它平台版本。

Claude 同步在 Windows、macOS 各自的原生 runner 上验证，同一工作流的两个平台作业串行维护索引。Windows x64/ARM64 保存官方完整 MSIX，不使用 setup 引导安装器，也不套用 OpenAI 的许可；Mac DMG/PKG 是兼容 Apple Silicon 和 Intel 的通用包。

Claude Windows 检查 MSIX 产品身份和有效 Authenticode；Mac 原生读取应用/PKG 元数据并核对签名。历史 Linux 条目保留原有官方索引与 DEB 包头校验标签，不升级为 APT GPG 验签。文档中的下载接口已核实，真实版本、最终 CDN、签名及安装结果以首轮 Actions 验收为准。

Claude Windows 固定 `latest/redirect` 入口使用匿名 GET，仅读取响应头后立即销毁正文；最终静态包仍使用 HEAD 获取大小与 ETag。2026-10-03 GitHub runner 公开探测确认 Windows 两个入口拒绝 HEAD（405），GET 则返回 307 到已允许的 `downloads.claude.ai/releases/`。

Claude Mac 的这两个浏览器下载入口在 runner 返回 403，并明确带有人机验证标记；同步器不会处理或绕过该验证。Mac 来源改用官方客户端公开 SDK 所使用的正常匿名更新协议：在原生 macOS runner，固定访问 `api.anthropic.com/api/desktop/darwin/<实际架构>/squirrel/update`，携带本次同步器自行生成的临时安装 UUID、已验证种子版本及 `sw_vers` 产品版本。不读取用户设备身份、账号配置或认证 Cookie；UUID 不出现在日志、COS 清单或公开下载页面。

官方更新 JSON 的 `currentRelease` 必须对应唯一 `releases[].updateTo`，其中完整 ZIP 的无查询参数地址、声明大小及 SHA-256 都须通过固定 schema。2026-10-07 起官方 feed 按芯片给更新 ZIP（`darwin/arm64/…`、`darwin/x64/…`，以前是 `darwin/universal/…`），所以 ZIP 地址接受 `universal` 或与本次查询架构一致的那一种，另一种芯片的地址照旧拒绝。通用 DMG/PKG 仍在 `darwin/universal/<版本>/Claude-<release ID>` 下，和分芯片 ZIP 同版本、同 release ID（2026-10-10 runner 实测 2.31226.1；同一位置的分芯片 DMG/PKG 是 404），所以同步的仍是通用包。用该 Mac 发布版本和 release ID 构造两个独立的 DMG/PKG 候选地址；这个格式对应关系来自实际官方下载样本，并非厂商承诺的长期跨格式接口。任何候选不存在、官方元数据或包内版本变化，都停止发布并保留原 latest。ZIP 的 SHA-256 只作元数据溯源，不作为 DMG/PKG 的文件摘要。

当前 `2.19675.0` 的两个候选还分别绑定正常官方浏览器下载后计算的大小和 SHA-256，依据保存在 `claude-mac-confirmed-sources.cjs`。将来官方更新 feed 给出新版本时自动解析新候选，不套用旧版浏览器摘要。DMG/PKG 均完整下载、原生验签后才可上传：固定 `Anthropic PBC`、Team `Q6L2SF6YDW`、Apple 根链和应用标识；PKG 还展开实际 payload，验证其中唯一应用的签名、Info.plist 版本及 Intel/Apple Silicon Mach-O。包壳的 PackageInfo 版本和 URL 中的 universal 字样不能代替这两项验证。

发布 latest 前，使用本次同一个匿名安装 cohort 重新请求官方 feed，并重查候选 HEAD；版本、release ID、声明 ZIP 指纹或候选大小/ETag 变化时不切换指针。同步日志只含固定阶段、平台、耗时、字节数和自有脱敏错误分类；latest 写入结果未知时独立读回确认，不覆盖或回滚，只有连接根本没建立时才重发；清理失败也不会掩盖此前的主错误。

Claude 备用文件保存在 `xingmang/offline/claude/<平台>/sha256-<摘要>/`，不可变候选清单保存在同一前缀的 `indexes/`。它们与星芒正式发布的 `xingmang/releases/` 和 `xingmang/latest.json` 分开，使用现有 `xingmang/*` 授权即可同步，无需扩大 CAM 权限。

官方源没有变化且已验证的 COS 对象指纹也没有变化时，跳过大包下载。没有经过校验的旧索引时，先完整下载官方原包；手动上传的同名对象必须与原包完整字节一致才可复用。

## 1. 准备 COS 上传身份

1. 在腾讯云 CAM 创建专用于安装包同步的子账号，并为其准备 API 访问凭据。
2. 创建自定义策略，使用 [cos-sync-policy.json](cos-sync-policy.json)。这份策略仅允许当前桶的 `xingmang/*` 和 `chatgpt/*` 两个前缀执行 GetObject、HeadObject、PutObject，Claude 备用包属于 `xingmang/offline/claude/`，Codex 插件目录属于 `xingmang/offline/codex-plugins/`，Grok 属于 `xingmang/offline/grok/`，OpenCode 属于 `xingmang/offline/opencode/`，Antigravity 命令行属于 `xingmang/offline/antigravity-cli/`，语音输入的模型属于 `xingmang/offline/speech/`。
3. 把策略关联给该子账号。同步脚本不需要删除文件、修改 ACL、管理存储桶或操作其它云产品的权限。
4. 存储桶使用标准存储、公有读私有写，版本控制保持关闭（2026-12-13 yoyo 定以后要上锁：改成私有读、只留各份清单公开，同步读回为此改成带凭证，见下文「读回带凭证」）。不可变版本目录和 `x-cos-forbid-overwrite` 用于防止包被覆盖；COS 的这项防覆盖头在开启桶版本控制后无效。

SecretId 和 SecretKey 直接填写到下节 GitHub Secrets，不经过聊天、源码、公开清单或工作流日志。

## 2. 配置 GitHub 环境与 Secrets

仓库：`xufei5620/xingmang-ai-manager`。

在 **Settings → Environments** 中配置：

| 环境 | 用途 | 保护规则 |
| --- | --- | --- |
| 既有 `release` | 星芒正式发布：用真证书出包、上传更新源 | 保留原有 required reviewers 和发布批准 |
| 新建 `cos-sync` | 星芒正式发布后的 COS 同步、手动导入、官方包的自动检查和同步 | Deployment branches 限定 `main`；不设置每次人工批准，否则定时任务和发版后的同步会停在等待批准 |

在 `cos-sync` 环境的 **Environment secrets** 中设置：

- `COS_SECRET_ID`
- `COS_SECRET_KEY`

2026-10-04 起星芒正式发布也改由 `cos-sync` 环境同步，`release` 环境里原来那两个 COS secret 已经没有作业读取，留着不碍事，也可以删掉。保留原有 R2 和 Mac 签名 Secrets。

在 **Settings → Secrets and variables → Actions → Variables** 配置仓库变量：

| 变量 | 当前值 |
| --- | --- |
| `COS_BUCKET` | `xingmang-downloads-1342302199` |
| `COS_REGION` | `ap-shanghai` |
| `XINGMANG_COS_SYNC_ENABLED` | `true`，在环境及 Secrets 配齐后开启 |
| `XINGMANG_COS_ACCELERATE` | 不设或 `false`；存储桶开了全球加速以后才设 `true`，见下文「网络不稳时」 |

Bucket/Region 可省略并使用上述默认值。首次上线前应先检查 `cos-sync` 环境的分支限制；自动创建的同名环境没有这些保护规则。官方同步还会检查仓库身份、`main` 分支和开关，使用只读 GitHub token。

## 3. 首次运行及后续发布

### 首次导入已发布的星芒安装包

运行 `sync-published-manager-cos`，选择 `main`；留空版本号导入最新正式 GitHub Release，也可指定正规发布标签。勾「只补历史」并填一个比 COS 当前版本低的标签时，只把 COS 上已有的这一版安装包和 GitHub Release 逐个完整比对，全部一致才记进 `history`，不上传文件、不改当前版本；有一个对不上就停下，什么都不写（2026-10-10 用它补了 0.2.15）。仅接受同一仓库的正式发布和安装包资产，下载后核对 GitHub 提供的大小及 SHA-256，再按安装包模式同步 COS。该模式不重新发布星芒、不修改 R2，也不伪造 GitHub Release 中没有的更新 companion 文件。未来正式发版仍同步完整发布产物。

观察 `[manager-sync]` 的固定阶段：GitHub 发布清单、下载位置、安装包下载/摘要、COS 文件完整回读、候选索引、latest 切换及清理。失败只输出阶段、已验证版本/平台和安全白名单分类；HEAD 探测分别标记超时、网络失败、HTTP 状态和被拒的重定向原因，绝不输出原异常、堆栈、文件路径、URL、Location 或认证正文。`not-written-by-this-run` 不表示此前的不可变文件未上传；`write-unconfirmed` 需要先读取远端状态；`published-and-read-back` 表示 latest 已完整回读确认，即使之后清理临时目录失败。清理错误单独记录，不盖掉原始同步失败。断网和超时按下文「网络不稳时」的规则等一等再重试；传安装包期间每 30 秒打一行 `stage-wait`（这个文件已传和总共的字节数），每次重试打一行 `retry`（第几次、要等多久、脱敏后的错误分类），`stage-complete`、`stage-failed` 带上这一阶段的耗时 `elapsedMs`。

### 官方 ChatGPT 包

#### 大包分块上传（默认关闭）

真实运行中，官方源下载正常而 COS 单连接 PUT 约为 50 KiB/s，大包可能超过既有上传期限。实现提供分块上传，而不是增加原 PUT 超时：`XINGMANG_COS_MULTIPART_ENABLED` 缺省或 `false` 保持原流程。负责人现场确认权限及存储桶版本控制关闭后，才在受保护环境设置为 `true`；本改动不修改线上变量、凭据或权限。

启用后，16 MiB 及以上的不可变文件使用 1 MiB（1,048,576 字节）分块；并发数 `XINGMANG_COS_MULTIPART_CONCURRENCY` 限定 4–8，默认 8，分块缓冲最多 8 MiB。2 GiB 文件上限对应最多 2048 块，低于 COS 的 10000 块限制；最大 Complete 请求 XML 为 181216 字节，64 KiB 上限仅用于响应读取。小文件、JSON 和固定可覆盖的那几份清单继续使用既有单次 PUT。调用方可以把这个起点调低（`createCosStore` 的 `multipartMinBytes`，1 字节到 16 MiB，只能调低）：Claude 桌面端组件同步调到 1 MiB，原因见下文那一节。上传先在同一个可信已打开文件句柄上核对完整 SHA-256，逐块 SHA-256 绑定实际发送内容，按 COS 协议签入查询参数与 Content-MD5。每块响应头等待至多六分钟，显式设置的更短调用方超时仍优先；分块调度总期限默认七十五分钟（已发出的请求收拢后退出，重试前的等待也算在里面），合并正文至多十分钟，Claude 官方包等平台作业仍限九十分钟。Codex 桌面端（官方 ChatGPT 包）的分块期限是一百二十分钟、平台作业限 150 分钟：Windows ARM64 包约 1 GB，实测传到 COS 只有 190~290 KB/s，七十五分钟传到约 850 MB 就会中止，一出新版就失败（#1082）。星芒正式发布和手动导入的作业限 330 分钟，单个安装包的分块期限同样放宽到一百二十分钟。每次请求重新生成有效期三十分钟的签名，覆盖单块请求；整体调度不会复用一份过期签名。

2026-10-03 的两个真实运行均在 4 MiB 单块等待响应头三分钟后失败：八并发运行 `37103271602` 在约 244 秒提交 58,720,256 字节，四并发对照 `37119586459` 在约 611 秒提交 96,468,992 字节，两次均未开始 Complete 且公共 GET 为 404。减并发未解决单块超时，因此提高这两项时间上限，以容纳近期约 900 MB 包的较慢传输。七十五分钟是分块调度上限，并非整个同步的保证耗时；源下载、在途请求收拢、合并及完整公共回读仍受各自预算和九十分钟作业硬期限约束，实际吞吐与成功率须继续用真实运行验收。

同日六分钟预算运行仍出现分块 HTTP 400；原日志没有 COS 错误码，不能将其认定为 RequestTimeout。现在仅对固定 COS HTTPS 域名的分块请求读取错误正文，限制为 4 KiB 和五秒（更短调用方正文预算优先），只从严格 XML 的唯一顶层 Code 提取固定白名单 `cosErrorCode`，不记录 Message、Resource、RequestId、TraceId、正文或认证数据。解析失败、超限、慢正文和断流仍保留原 HTTP 状态；重定向不读取或跟随。

诊断白名单包括官方定义的 UserNetworkTooSlow、IncompleteBody、EntitySizeNotMatch、MissingRequestBodyError、BadRequest、InvalidRequest、UnexpectedContent、EntityTooLarge 和 MalformedXML。无法提取 Code 时，`cosErrorBodyStatus` 区分未知错误码、空正文、UTF-8/XML 格式、额外或重复字段、实体、编码、长度、超限、超时和断流；`cosErrorBodyBytes` 是读取字节数（最多记 4096，超限由状态表示），`cosErrorContentType` 仅为 missing/xml/json/html/text/other 固定分类。未知 Code 与原始响应头仍不输出。诊断集合与重试集合分别限定，只有下文明确列出的条件可重试；此前未记录 Code 的真实 HTTP 400 原因仍未确定。

同日运行 `37134516231` 在 Windows x64 上传 291543056 字节包的阶段于 130954 毫秒失败，安全诊断为分块 PUT 等待响应头时 ECONNRESET（当时每块 4 MiB）；Complete 尚未开始，完整公共回读为 404，latest 未写。这证明该次出现连接断开，不能确认此前 HTTP 400 为 UserNetworkTooSlow。现将单块缩至 1 MiB，以减少一次失败需要重发的数据；请求数约增至四倍，实际可靠性与吞吐仍需真实运行验收。

随后 ChatGPT 运行 `37136334139` 的 Windows x64 作业明确返回 HTTP 400 UserNetworkTooSlow，469 字节 XML 已被安全识别。Claude 运行 `37137350933` 的 Mac 作业完成 377037896 字节 DMG 的完整回读和 HEAD 验收后，384935158 字节 PKG 在已提交 304087040 字节时遇到分块 PUT EPIPE；DMG/PKG 原生验证已过，但 PKG 未开始 Complete，完整公共 GET 为 404，latest 未写。依据这两种已观察到的错误，分块重试集合补充 EPIPE 与 HTTP 400 UserNetworkTooSlow，不将未知 HTTP 400 推定为可重试。

同一 UploadId、partNumber 和已通过 SHA-256 校验的 Buffer，遇响应头/正文超时，连接被重置、拒绝、中断或找不到路由（ECONNRESET、ECONNREFUSED、ETIMEDOUT、EPIPE、EAI_AGAIN、EHOSTUNREACH、ENETUNREACH、ERR_STREAM_PREMATURE_CLOSE），HTTP 429/5xx，或安全识别为 HTTP 400 RequestTimeout / UserNetworkTooSlow 时，按下文「网络不稳时」的写入规则等一等再重发，每块最多十次。每次重新签名；开始等待前先看会不会超过截止时间、其它 worker 是否已经失败，等待中其它 worker 失败会立刻叫醒它停下。校验失败、证书错误、ENOTFOUND、403/404 和其它 HTTP 4xx 不重试。官方协议规定同一 UploadId/partNumber 的后一次上传覆盖前块，因此重发同一内容可恢复已保存但响应丢失的分块，无需额外 ListParts 权限。Init 同样按这些条件重试，回执丢失最多留下一个不含分块的空会话；Complete 只在连接根本没建立（ECONNREFUSED、EAI_AGAIN、EHOSTUNREACH、ENETUNREACH）时重发；Abort 不重试。

仅需要在原有两个对象前缀范围增授四项 CAM action：`cos:InitiateMultipartUpload`、`cos:UploadPart`、`cos:CompleteMultipartUpload`、`cos:AbortMultipartUpload`。不需要 List、Copy、ACL、公开对象 DELETE 或扩大资源前缀。Init 与 Complete 都签入 `x-cos-forbid-overwrite: true`；官方文档明确该头不保护开启版本控制的桶，因此启用前必须核实桶版本控制仍为关闭。本模块不自行访问或修改桶配置。

Complete 的 HTTP 200 可能只是开始合并。代码等待有界完整正文并严格核对 XML 根、唯一字段及桶/对象身份，拒绝 Error、DTD/实体注入和重复字段。响应 Location 不用于下载，最终仍从固定 COS HTTPS 公共地址完整 GET 核对大小、SHA-256 和类型，成功后上层才可发布 latest。Complete 结果未知时不再 Complete、PUT、覆盖或回滚，也不中止可能仍在合并的会话；先回读，无法确认时停止并由负责人核实远程状态。分块失败只会在全部在途分块结束后 Abort 本次成功初始化且身份匹配的 UploadId；Abort 失败保留主错误，且不会删除公开对象。初始化回执未知时不猜测 UploadId 或列举其它会话，需负责人核查残留未完成分块。

协议依据：[初始化](https://cloud.tencent.com/document/product/436/7746)、[上传分块](https://cloud.tencent.com/document/product/436/7750)、[合并](https://cloud.tencent.com/document/product/436/7742)、[中止](https://cloud.tencent.com/document/product/436/7740)、[错误码](https://cloud.tencent.com/document/product/436/7730)、[上传概览](https://cloud.tencent.com/document/product/436/65935)。这是本地 mock 验证的能力，不能当作实际上传速度或生产权限已验收。

1. 合并工作流后，打开 **Actions → sync-chatgpt-official-cos → Run workflow**。
2. 分支选 `main`。首次及最终验收选 `all`，目标为四个 Windows/macOS 平台包及两个 Windows 许可对象。选择器将其展开为四个固定平台作业，`max-parallel: 1` 顺次运行，各自限 150 分钟并保留原 Windows 校验环境；四个平台都出新版又都传得慢时，整次运行可能超过六小时的定时间隔，这时下一次定时运行排队等它结束（同一并发组只留最新的一个排队），不会两次同时写 COS；整个工作流只有四项全成功才算成功。手动入口也支持 `windows`、`macos` 和四个 Windows/macOS 精确平台标识，便于定位单项故障。
3. 观察 `[chatgpt-sync]` 日志的阶段、平台、耗时、传输方法及字节数。首次会下载、校验和上传大包，后续没有变化时仅检查小清单与响应头。日志只输出固定阶段与白名单错误分类，不输出请求认证、签名 URL 或服务器正文。
4. 成功后访问 `https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/chatgpt/latest.json`，检查文件地址、大小、SHA-256 和验证范围。

已有手动上传的 `chatgpt/windows-x64/26.930.2377.0/ChatGPT-x64.msix` 及同目录许可可以保留；同步会校验完整内容后复用，不会把同名不同内容默默替换。

若运行已经写入部分不可变包、最后一个平台失败，先核对失败阶段和远端对象状态。可选精确标识（例如 `macos-arm64`）定位恢复，再运行 `all` 完成验收。单项同步会保留已有索引中的其它平台和许可；首次没有索引时，单项成功仅代表该平台已入库，不能当成四个 Windows/macOS 平台全部成功。

每个平台验证和完整读回成功后才累计发布它自己的索引条目，因此四项不是同一个原子版本快照。首轮运行途中可暂时只有部分平台；后续失败保留已确认的其它平台。两个 Windows 架构各带自己的包版本：x64 先同步到新版时，ARM64 那条保留它上一次核过的包和许可，直到它自己的作业成功再换成新版（以前是直接删掉，ARM64 那次传不完时 ARM 客户在桶里一份都没有，#1061 第 8 条）；任何一条都不能比清单顶上的 `windows.buildVersion` 新。两个 Windows 许可各随对应平台单独校验保存；其它平台的验证标签不升级为尚未完成的原生签名验证。所选作业全成功后，还会通过不带凭据的固定 HTTPS 公共读取与生产者 schema 验收最终索引；`all` 必须包含四个 Windows/macOS 平台及配对的两份 Windows 许可，缺项时失败并保留部分索引，按精确平台恢复，不把四项曾经各自成功当作最终索引完整。选中的 Windows 平台留在上一版不算没同步完：要么它在等官方换包（见下文「等包」，等过一天它自己的作业就报错），要么串行作业之间官方又出了新版，下一次定时同步会补上。

安全错误分类区分响应头超时、正文超时、HTTP 状态、断流、ETag/大小/摘要不一致，以及 PUT 与公共完整回读的各自原因。`latestState: write-unconfirmed` 表示最新索引写入结果未知，需要先读取远端状态；`published-and-read-back` 表示索引已发布并回读确认，即使随后临时目录清理失败。清理失败不会盖掉此前的主错误。

OpenAI 的 Windows 更新清单有时先换成新版，过十几个小时才换可下载的 MSIX（2026-10-17 第 51 次、10-24 第 78 次运行都是：清单写新版，包还是上一版，签名照常）。这时包的身份、架构、发布者和签名都对、只是版本比清单旧，而且桶里这一架构还有一条 24 小时内核过的上一版（看它的 `checkedAt`，同客户端认桶的期限），就算「等包」：这一架构不入桶、不写清单、不刷 `checkedAt`，作业照样成功，日志打一行 `package-pending`（清单版本、包版本、桶里的版本和上次核对时间），运行页上有一条「等官方换包」提示；同一次运行里的其它平台照常同步。另一架构先换了新版时，这一架构在桶里的上一版照样留着，也能这样等。因为等包时不刷 `checkedAt`，从上一次同步成功算起超过 24 小时还是旧包，或者桶里本来就没有这一架构，就照旧失败，`failure.code` 是 `package-version-behind`，`failure.observed` 里是两边的版本，连着两次照常开报警 issue。签名坏了、身份不对、包比清单还新，不管版本落后没有都照旧报各自的错。

期限仍为 GET/HEAD 响应头 30 秒、GET 正文与普通 PUT 响应头 20 分钟、原生 Windows 检查 120 秒、整个作业 150 分钟；分块预算见上文，断网时的等待与重试见下文「网络不稳时」，日志计时使用单调时钟。最终切换索引前重新核对所选官方源的指纹及 Windows/Mac 元数据，避免长时间同步后将已经变化的 `latest` 源快照继续公布。重试不调整上传身份的权限。

### 星芒正式发布

按既有发布手册运行 `publish-release` 并批准本次正式发布。COS 开关开启后，publish 作业传完更新源、建好 GitHub Release，`cos-sync` 作业接着同步该次完整发布产物，不用再批。它最长跑 330 分钟：0.2.15 一批 709 MB，GitHub 的机器要传一到一个半小时。Linux 是否正式分发仍由既有 `XINGMANG_PUBLISH_LINUX` 开关决定，不会通过 COS 绕过它：`cos-sync` 只同步 publish 当时实际发了的平台（publish 的 `outputs.linux`），之后改了开关再重跑也不会多出 Linux。

`cos-sync` 失败不影响更新源和 GitHub Release，客户端照常自动更新。打开这次运行，在左边作业列表里把鼠标移到 `cos-sync` 上点重跑按钮（或打开它的日志点 **Re-run this job**），只重跑它、不用再批：已经传好的文件不再上传，只完整下载核对一遍；中断的那个文件重新开一次分块上传。别点 **Re-run failed jobs**：同一次运行里还有别的作业红着时（比如 Linux 开关关着、Linux 出包红了），它会把依赖它们的 publish 也带着重跑，又要批一次、又传一遍更新源。构建产物保留 14 天，期间都能这样重跑。

整条 `publish-release` 同一时间只跑一次，`cos-sync` 还在传时再触发发布，新的运行会排队等它传完。着急的话，在上一次运行的页面点 **Cancel workflow** 停掉同步：更新源和 GitHub Release 已经发完，不受影响；新版本同步完会把 `xingmang/latest.json` 换成新版本，上一版不用补传。

成功后访问 `https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/latest.json`。这一 JSON 索引使用绝对下载地址；版本目录里的原更新清单与安装包位于同目录。

### Claude 桌面备用包

打开 **Actions → sync-claude-official-cos → Run workflow**，分支选 `main`，首次选 `all`。定时与 `all` 覆盖 Windows x64/ARM64 和 Mac 通用 DMG/PKG 四个安装包。也可只重跑 `windows`、`macos`，或精确选择 `windows-x64`、`windows-arm64`、`macos-dmg-universal`、`macos-pkg-universal`；精确选择沿用同一来源、原生验证和完整读回流程，平台作业保留索引中的其它已发布平台（包括历史 Linux 条目）。成功后检查 `https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/offline/claude/latest.json`。沿用现有 `xingmang/*` 的 GetObject、HeadObject、PutObject 权限和 GitHub Secrets，不增加 `claude/*` 授权或创建新密钥。

### Codex 插件目录

Codex 自己启动时要从 GitHub 同步 `openai/plugins` 这份目录，国内常常同步不下来，星芒替它下第一份（`electron/codex-plugin-catalog.ts`）。`sync-codex-plugins-cos` 把这份目录放进桶里：

- 先问 GitHub 接口 `main` 现在是哪个提交（`api.github.com/repos/openai/plugins/commits/main`，带本次运行的只读 `GITHUB_TOKEN`，免得共用机器的匿名额度不够）。和 `latest.json` 里的提交一样、桶里那个文件也还在，就什么都不做。上游一两周才变一次，所以绝大多数运行一分钟内就结束。
- 变了才下 `codeload.github.com/openai/plugins/tar.gz/<提交号>`（不跟跳转，上限 150 MB），解开核一遍：压缩包自己写的提交号要和接口说的一样；路径不许有 `..`、反斜杠、冒号、Windows 保留名、以点或空格结尾的段，不许只差大小写的重名；`.agents/plugins/marketplace.json`（`openai-curated`）和 `api_marketplace.json`（`openai-api-curated`）两份清单都在、每个插件都有名字和来源。这些和客户端收 GitHub 那份时的规矩一样，客户端会拒的不传上去。核不过时日志里 `stage-failed` 的 `archiveCheck` 写着是哪一条。
- 压缩包传到 `xingmang/offline/codex-plugins/sha256-<SHA-256>/openai-plugins-<提交号>.tar.gz`（`application/gzip`，不可覆盖），完整回读核过，最后才改 `latest.json`。一次二十来 MB，桶里每变一次多存一份，旧的不删。
- 在 Ubuntu 机器上跑，不用 Windows/Mac：这份目录没有签名可核。部分插件写着「专有」许可（`docs/RECON-CODEX-PLUGINS.md` 第 2 节），由我们转发，yoyo 2026-10-13 已接受。

打开 **Actions → sync-codex-plugins-cos → Run workflow**，分支选 `main` 即可手动跑一次。成功后检查 `https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/offline/codex-plugins/latest.json`。沿用现有 `xingmang/*` 的权限和 Secrets，不用新密钥。

### Grok CLI（Windows）

星芒在 Windows 上装 Grok 是从 xAI 官方下载目录取已签名的 `grok-<版本>-windows-<架构>.exe`（`electron/grok-installer.ts`），国内多半连不上。`sync-grok-cos`（`scripts/sync-grok-cos.cjs`）把同一个文件放进桶里：

- 每次问 xAI 现在的 stable（`https://x.ai/cli/stable`，备用 `storage.googleapis.com/grok-build-public-artifacts/cli/stable`），再读本仓 `electron/cli-verified-versions.ts` 里 Grok 的推荐版本（星芒默认装它）。这两版的 x64、ARM64 都要在桶里；已经在桶里、对象大小和 ETag 没变的不再下，所以多数运行几分钟就结束。
- 缺的那几个才从 xAI 下（x.ai 不通换 GCS 备用地址，不跟跳转，1 MB～512 MB），在 Windows 机器上先核 PE 头写的芯片和文件名一致，再用 `Get-AuthenticodeSignature` 核签名有效、签名者是 xAI 的两张证书之一：1.0.53 及更早是 X.AI LLC（SSL.com 签发），1.0.54 起是 X Corp.（GlobalSign 签发），签名者和签发机构都要对上（和客户端 `trusted-native-cli.ts` 同一份名单，#1051），核不过不传。文件不在同步机器上运行。
- 失败时日志里搜 `stage-failed`，`failure.code` 是原因（#1084）：仓库里的许可文件缺了或是空的 `license-unreadable`（`stage` 是 `read-license`，在下载任何东西之前），签名状态不是有效 `package-signature-invalid`，签名有效但签名者或签发机构不在名单上 `package-signer-mismatch`（多半是 xAI 又换了证书，两份名单要一起改），PE 头写的芯片和文件名不一致 `package-identity-mismatch`，签名检查程序没跑成 `inspector-failed`、结果读不出 `inspection-unparsable`，桶里清单不对 `cos-index-invalid`。签名对不上时 `failure.observed` 里是实际读到的签名状态、签名者和签发机构（公开的证书信息），芯片对不上时是 PE 头写的芯片；`sourceHost` 是这份文件从哪个官方地址下的。x.ai 和 GCS 每个没通的地址各打一行 `source-attempt-failed`，带地址名和脱敏后的原因（比如 HTTP 状态码），两个都不通时能看到各自卡在哪。
- 传到 `xingmang/offline/grok/<windows-x64|windows-arm64>/sha256-<SHA-256>/grok-<版本>-windows-<x86_64|aarch64>.exe`（`application/octet-stream`，不可覆盖），完整回读核过，最后才改 `latest.json`。清单留最近 12 版（stable 和推荐版本一定在），旧版文件不删；x64 一个一百六七十 MB。
- 在 Windows 机器上跑，因为签名只有 Windows 能核。
- Grok 是 Apache-2.0，转发要带上许可原文和 xAI 自己的第三方声明（决定单 D98，yoyo 2026-11-11 定「桶照旧」）。程序都传完、核过以后，把仓库里 `scripts/cos-licenses/grok-cli/` 的 `LICENSE.txt`、`THIRD_PARTY_NOTICES.md` 原样传到 `xingmang/offline/grok/licenses/sha256-<SHA-256>/<文件名>`（`text/plain; charset=utf-8`，不可覆盖），完整回读核过，写进 `latest.json` 顶层的 `license`：`spdx`（`Apache-2.0`）和 `files[]`，每份的 `fileName`、`key`、`url`、`bytes`、`sha256`、`contentType`、`cosEtag`。桶里已经有、对象没变的不再传；没变的运行照旧只刷新 `checkedAt`。文件从哪来、什么时候要改见 `scripts/cos-licenses/README.md`。客户端不读这个字段。

打开 **Actions → sync-grok-cos → Run workflow**，分支选 `main` 即可手动跑一次；抬了 Grok 推荐版本、不想等下一次定时同步时也这么做。成功后检查 `https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/offline/grok/latest.json`。沿用现有 `xingmang/*` 的权限和 Secrets，不用新密钥。

### OpenCode 桌面端（Mac，已停）

2026-12-06 yoyo 定 OpenCode「整个下架」：星芒不再显示、安装、更新、连接它，往桶里同步它的 `sync-opencode-cos` 跟着停了，
工作流、`scripts/sync-opencode-cos.cjs` 和它的测试都删了（要看当时怎么做的，翻这一天之前的提交）。桶里
`xingmang/offline/opencode/` 下已经传上去的包、许可文件和 `latest.json` 一个不动，`xingmang/offline/opencode/latest.json`
也从可覆盖清单里拿掉了，不再有脚本能改它。`scripts/cos-licenses/opencode-desktop/` 留着，对应桶里那份许可原文。

### Antigravity 命令行（agy）

星芒一键装 agy 要问谷歌的版本清单（`antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<windows_amd64|windows_arm64|darwin_amd64|darwin_arm64>.json`，客户端读它的写法在 `electron/antigravity-cli-release.ts`），再从 `storage.googleapis.com/antigravity-public/antigravity-cli/<版本>-<构建号>/…` 下文件，国内都连不上。`sync-antigravity-cli-cos`（`scripts/sync-antigravity-cli-cos.cjs`）把同一个文件原样放进桶里：

- 同一个作业在 Windows、Mac 两台机器上各跑一次（`runs-on` 按矩阵，脚本按机器自己的系统决定做哪一半，不收参数）。Windows 那次只管两种芯片的 `agy.exe`，写 `windows.json`；Mac 那次只管两种芯片的 tar.gz，写 `macos.json`。两边写的东西不重叠，所以同时跑。
- 每次问这台机器那两份清单。清单要 16 KB 以内、版本号和构建号形状对、`url` 正好是按版本和构建号拼出来的谷歌存储地址、`sha512` 是 128 位十六进制，跟客户端同一条规矩。两种芯片的版本或构建号不一样时这一轮不发（`source-changed`），比桶里最新的还旧也不发（`version-regressed`），都停在 `source-compare`。
- 已经在桶里、SHA-512 一样、对象大小和 ETag 没变的不再下；要下的不跟跳转（1 MB～512 MB），按清单的 SHA-512 核。Windows 的在 Windows 机器上核 Authenticode：有效、主体是 Google LLC（Mountain View, California, US）、签发机构是 DigiCert Trusted G4 Code Signing RSA4096 SHA384 2021 CA1，PE 头里的芯片对得上。Mac 的在 Mac 机器上解开：必须正好是一个普通文件 `antigravity`，`codesign --verify --strict` 满足谷歌的 Developer ID 要求（identifier `cli`、团队 `EQHXZ8M8AV`），`lipo` 看到的芯片里有这个平台的。核不过不传，下来的东西一律不运行。
- 传到 `xingmang/offline/antigravity-cli/<windows-x64|windows-arm64|macos-arm64|macos-x64>/sha256-<SHA-256>/agy-<版本>-<平台>.<exe|tar.gz>`（`application/octet-stream` 或 `application/gzip`，不可覆盖），完整回读核过，最后才改清单。清单留最近 4 版，旧版文件不删；1.5.15 的 Windows 程序一个两百三四十 MB，Mac 的包九十 MB 上下。
- 清单的字段：`schemaVersion` 1、`product` `antigravity-cli`、`family`（`windows` 或 `macos`）、`generatedAt`、`checkedAt`（这次问过谷歌的时间，没变也刷新它）、`releases[]` 从新到旧，每版 `version`、`build` 和 `files[]`；每个文件 `platformId`、`platform`、`architecture`、`manifest`、`key`、`url`（桶地址加 `key`）、`bytes`、`sha256`、`sha512`（十六进制，和谷歌清单一致）、`contentType`、`verification`（`windows-authenticode-google` 或 `macos-developer-id-google`）、`sourceUrl`、`cosEtag`。
- agy 是谷歌的闭源程序，跟 Claude、Codex 桌面端一样原件转发，不另带许可文件（D98 只管开源的 Grok、OpenCode）。

打开 **Actions → sync-antigravity-cli-cos → Run workflow**，分支选 `main` 即可手动跑一次。成功后检查 `https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/offline/antigravity-cli/windows.json` 和同目录的 `macos.json`。沿用现有 `xingmang/*` 的权限和 Secrets，不用新密钥。客户端怎么读这两份清单在 `electron/antigravity-cli-bucket.ts`。

### Antigravity 桌面端

星芒一键装 Antigravity 桌面端要问谷歌给它自己更新用的清单（`antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-<x64|arm64>-<win|mac>.yml`，客户端读它的写法在 `electron/antigravity-desktop-release.ts`），再从 `storage.googleapis.com/antigravity-public/antigravity-hub/<版本>-<构建号>/…` 下安装包，国内多半下不动。`sync-antigravity-desktop-cos`（`scripts/sync-antigravity-desktop-cos.cjs`）照 agy 那一条把同一个文件原样放进桶里：

- 同样在 Windows、Mac 两台机器上各跑一次，脚本按机器自己的系统决定做哪一半。Windows 那次管两种芯片的 NSIS 安装包，写 `windows.json`；Mac 那次管两种芯片的 zip，写 `macos.json`。
- 清单读法和客户端同一条规矩：16 KB 以内，逐行读，只认 `version`、`files` 下唯一一个 `url`、`sha512`（base64）和 `size`，`url` 必须正好是按版本和构建号拼出来的谷歌存储地址。两种芯片的版本或构建号不一样时这一轮不发（`source-changed`），比桶里的还旧也不发（`version-regressed`）。
- 桶里那份版本、构建号、SHA-512 一样，对象大小和 ETag 没变的不再下；要下的不跟跳转（16 MB～1 GB），大小和 SHA-512 必须和清单一致。Windows 的在 Windows 机器上核 Authenticode：有效，主体和签发机构跟 agy 那一条是同一份（从 `sync-antigravity-cli-cos.cjs` 引用，不另抄一份）。NSIS 安装包外壳是 32 位的，所以不核 PE 头里的芯片。Mac 的在 Mac 机器上解开：必须正好是一个 `Antigravity.app`，bundle id `com.google.antigravity`、版本号和清单一致，`codesign --verify --strict --deep` 满足谷歌团队 `EQHXZ8M8AV` 的 Developer ID 要求，Gatekeeper 放行，`lipo` 看到的芯片里有这个平台的。核不过不传，下来的东西一律不运行。
- 传到 `xingmang/offline/antigravity-desktop/<windows-x64|windows-arm64|macos-arm64|macos-x64>/sha256-<SHA-256>/<Antigravity-x64.exe|Antigravity-arm64.exe|Antigravity-darwin-arm64.zip|Antigravity-darwin-x64.zip>`（`application/octet-stream` 或 `application/zip`，不可覆盖），完整回读核过，最后才改清单。清单只写当前一版，旧版文件不删；2.34.0 一个包一百几十 MB。
- 清单的字段：`schemaVersion` 1、`product` `antigravity-desktop`、`family`、`generatedAt`、`checkedAt`（这次问过谷歌的时间，没变也刷新它）、`version`、`build`、`files[]`；每个文件 `platformId`、`platform`、`architecture`、`kind`（`installer` 或 `app-archive`）、`format`（`exe` 或 `zip`）、`fileName`、`type`、`verification`（`windows-authenticode-google` 或 `macos-developer-id-notarized`）、`version`、`key`、`url`（桶地址加 `key`）、`size`、`sha256`、`sha512`（十六进制）、`sourceUrl`、`cosEtag`。这是 `desktop-package-bucket.ts` 认的 `files` 格式，跟 Claude、OpenCode 那两份同一种写法，多了顶层的 `checkedAt`。
- 跟 agy 一样是谷歌的闭源程序，原件转发，不另带许可文件。

打开 **Actions → sync-antigravity-desktop-cos → Run workflow**，分支选 `main` 即可手动跑一次。成功后检查 `https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/offline/antigravity-desktop/windows.json` 和同目录的 `macos.json`。沿用现有 `xingmang/*` 的权限和 Secrets，不用新密钥。

### Claude 桌面端的工作区和 Mac 程序

Claude Desktop 自己要从官网下两样东西，国内下不动：点进 Cowork 时下的工作区（每个平台一个 1.3 GB 左右的系统盘外加内核等小文件），Mac 上聊天和 Code 要用的 Claude Code 程序包（`claude.app.tar.zst`，一百来 MB）。网络加速 2026-10-30 下线后，yoyo 11-03 定：这两样搬进桶里，由星芒放进 Claude 自己的文件夹，不用加速。11-19 他要先把桶搬起来，所以同步先合进 main；客户端去桶里取、放进 Claude 文件夹的那部分 0.2.25 起有（`claude-desktop-workspace-seed.ts` 放工作区、`claude-desktop-mac-code-seed.ts` 放 Mac 程序，Cowork 虚拟机里那份 Linux 版 Claude Code 由 `claude-desktop-vm-code-seed.ts` 从 npm 国内镜像放，不走桶）。`sync-claude-components-cos`（`scripts/sync-claude-components-cos.cjs`）负责搬：

- 每一部分先下一份最新的 Claude 安装包，只解出里面的 `app.asar`，读出这一版 Claude 要的工作区和 Claude Code 版本、Mac 程序包的校验值。Windows 和 Mac 不同步换版（11-19 Windows 商店版是 5.11492.5，Mac 是 6.6395.1，两边要的工作区不是同一版），所以 Windows 工作区那两部分读 Windows 商店版 x64（`win32/x64/msix/latest/redirect`，星芒在 Windows 上装的就是它），Mac 工作区和 Mac 程序那三部分读 Mac 通用版 zip（`api.anthropic.com/api/desktop/darwin/universal/zip/latest/redirect`，只读响应头里那一跳，必须跳到 `downloads.claude.ai/releases/darwin/universal/` 下的 zip；claude.ai 上同一个入口在 GitHub 的机器上被人机验证挡着）。自己从官网下了 Windows 6.x 安装版的客户，要的工作区桶里可能没有，客户端照旧交还 Claude 自己去官网下。
- 读法和桶里的位置用的是客户端同一套代码：作业先 `npm ci --ignore-scripts`、编译主进程，脚本再加载 `dist-electron/` 里的 `claude-desktop-component-manifest.js`（读清单）和 `claude-desktop-component-keys.js`（算位置），所以同步传的位置和客户端去取的位置是同一个函数算的（`electron/claude-desktop-components-sync.test.ts` 也钉着）。
- 五部分（`vm-win32-x64`、`vm-win32-arm64`、`vm-unix-x64`、`vm-unix-arm64` 四份工作区，`code-mac` 两种芯片的程序包）各一台 Ubuntu 机器同时跑。每个文件先 HEAD 桶里的位置：大小和 `x-cos-meta-sha256` 都对得上就跳过，所以没出新版时几分钟就结束；位置上有东西但对不上就停下报警，不覆盖。
- 缺的才从 `downloads.claude.ai` 的两个固定目录下（`/vms/linux/<x64|arm64>/<工作区版本>/<文件>.zst`、`/claude-code-releases/<版本>/darwin-<芯片>/claude.app.tar.zst`，不跟跳转），大小和 SHA-256 必须和清单一字不差，再原样传到 `xingmang/offline/claude-components/vm/<工作区版本>/<win32|unix>-<x64|arm64>/<SHA-256>/<文件>.zst` 或 `…/code/<版本>/darwin-<芯片>/<SHA-256>/claude.app.tar.zst`（`application/zstd`，不可覆盖），完整回读、HEAD 核过才算完。下下来的东西不运行、不解开。
- 不核安装包签名：安装包在这里只用来知道该搬哪几个官网文件。客户电脑上放之前还要拿它**自己装的那份** Claude 里写的校验值再核一遍，桶里的东西对不上就丢掉不放，所以桶出了问题最多是客户白下一次。
- 没有 `latest.json`：客户端按自己的 Claude 版本算位置，桶里只增不改。一版工作区四个平台约 5.2 GB、换一版传一次（往上海分块约 190~300 KB/s，每份一个半小时上下，单个文件分块期限 4 小时，作业限 330 分钟）；程序包跟 Claude Code 版本走，大约一周一次。旧版不删，要清可以在桶上设生命周期规则（桶设置，负责人决定）。
- 大文件要走分块上传，所以 `cos-sync` 环境的 `XINGMANG_COS_MULTIPART_ENABLED` 得是 `true`（Codex 桌面端那条同步已经靠它传 700 MB 以上的包）；关着时工作区那四部分会在上传那一步失败报警，程序包那部分照常。这条同步 1 MiB 及以上的文件都分块传，不等通用的 16 MiB：11-21 GitHub 的机器往上海一条连接只有 10~18 KB/s，工作区里约 15 MB 的 `vmlinuz.zst` 一次性 PUT 要传 14~20 分钟，传完 COS 回 HTTP 400（单次 PUT 不读错误正文，看不到是哪个错误码），或者 20 分钟还没传完就超时，Windows 两部分连着红（#2069）；同一时段分块并行传的 rootfs 和 Mac 程序包都传上去了。
- 客户端那部分（0.2.25 起）带远程开关：`claude-desktop-workspace-seed` 关工作区，`claude-desktop-code-seed` 关 Mac 程序（跟 Windows 放程序共用），见 `docs/SERVICE-STATUS.md`。账单不对先关开关，同步可以照跑。客户端在装好或更新好 Claude Desktop、开机、从星芒点「打开」时就下工作区，不等客户点进 Cowork（yoyo 11-20 定），每台约 1.3 GB；同一版每台电脑 7 天内最多下一次。2026-12-13 起只替确认有余额的账号放（没登录、余额为 $0 或一时读不到余额时不放，开机那次先等登录恢复完），见下文「只给有余额的账号下」。
- Mac 程序什么时候放（2026-12-06 起）：除了从星芒点「打开」前那一次，开机、装好或更新好、点「打开」以后、首页检测到 Claude Desktop 时都在后台看一眼，缺就放，Claude 开着也放；后台失败了同一版 30 分钟内不再试。以前只在点「打开」时放、Claude 开着就跳过，客户从启动台直接开或者一直开着它，就一次都放不上，开对话时报「Couldn't download Claude Code」（12-06 客户截图）。12-06 拆 18.35363.2 核过：放的位置 `<userData>/claude-code/<版本>/<校验值前 12 位>/claude.app`、认法（程序能执行、`.verified` 对得上、Mach-O 是这台机器的芯片）都没变；它每次开对话、点「Try again」都先看盘上这份在不在，在就直接用，盘上一份能用的都没有才去官网下。它新加了 Claude Code 自己升级（按远程开关、分批放），下不动就留在它程序里写的那一版，所以桶里只备程序里写的那一版就够。开着时只往全新的 `<编号>/` 里放，它自己没装完的那份不动。

打开 **Actions → sync-claude-components-cos → Run workflow**，分支选 `main` 即可手动跑一次（五部分都跑，已经在桶里的跳过）。日志里搜 `"event":"plan"` 看这次读到的工作区版本、Claude Code 版本和要搬的文件，搜 `stage-failed` 看卡在哪一步。沿用现有 `xingmang/*` 的权限和 Secrets，不用新密钥。

### 语音输入的两个模型

语音输入在客户电脑上认字，要两个模型文件：`SenseVoiceSmall-Q8_0.gguf`（252,684,608 字节，把话认成字）和 `silero-vad-v6.2-F32.gguf`（1,241,056 字节，听出有没有人在说话）。它们不随安装包，客户第一次用时才下，所以先原样搬进桶里。`sync-speech-models-cos`（`scripts/sync-speech-models-cos.cjs`）负责搬：

- **只手动跑，跑成一次就行。** 模型不会自己变，没有定时，也就没有下一节的报警作业；失败直接看那次运行。再点一次只把桶里的两个文件完整读一遍核对，不下载、不上传。
- 来源是 Hugging Face 上的两个仓库（`handy-computer/SenseVoiceSmall-gguf`、`handy-computer/silero-vad-v6.2-gguf`），修订号写死完整的 40 位，不用会变的分支名。Hugging Face 回一跳转到它自己的存储，脚本只读那一跳的响应头、只认 `hf.co` 或 `huggingface.co` 下面的 https 地址，再照共用的下载函数下（不再跟跳转）。大小和 SHA-256 写死，差一个字节就停，不上传。
- 传到 `xingmang/offline/speech/1/<文件名>`（`application/octet-stream`，不可覆盖），完整回读、HEAD 核过才算完。桶里已有同名文件时整份读回来核：一样就跳过，不一样就停下，不覆盖，由人去看是怎么来的。
- 许可和署名先传、再传模型：`scripts/cos-licenses/speech-models/` 的三份放在 `xingmang/offline/speech/1/licenses/sha256-<摘要>/`，来历见该目录 README。
- 换模型：改脚本里的修订号、大小、SHA-256，同时把目录号 `1` 换成下一个；旧目录不删不改，老版本客户端还在用。客户端 `electron/speech/model-files.ts` 是同一份数字，两边一起改。
- 1 MiB 起就分块传，理由和 Claude 工作区那条一样，要 `XINGMANG_COS_MULTIPART_ENABLED` 是 `true`。按往上海 190~300 KB/s 算，253 MB 要一二十分钟，作业限 120 分钟。

打开 **Actions → sync-speech-models-cos → Run workflow**，分支选 `main`。最后一行日志里两个文件都是 `uploaded`（第一次）或 `present`（以后）就是好了；红了搜 `stage-failed`，`failure.code` 是原因。沿用现有 `xingmang/*` 的权限和 Secrets，不用新密钥。

### 同步失败报警

七条官方定时同步（Claude、Codex 桌面端离线包，Codex 插件目录，Windows 版 Grok，Claude 桌面端的工作区和 Mac 程序，Antigravity 命令行，Antigravity 桌面端；Mac 版 OpenCode 那条 2026-12-06 随它下架删了）各带一个 `alert` 作业（`scripts/cos-sync-alert.cjs`），等其它作业结束后看这次定时同步有没有失败（作业失败、取消或超时都算）：

- 第 1 次失败不出声；**连续第 2 次**失败就开一条 issue「离线包同步连续失败：Claude 桌面端 / Codex 桌面端 / Codex 插件目录 / Grok CLI（Windows） / Claude 桌面端的工作区和 Mac 程序 / Antigravity 命令行 / Antigravity 桌面端」，指派给仓库负责人，写明连续几次、最早从什么时候、最近一次运行的链接和红的是哪个作业（离线包是哪个平台）。
- 之后再失败只更新这条 issue 的正文，不另开；下一次定时同步成功就自动留言「恢复正常更新」并关闭。
- 手动运行（Run workflow）不计数，也不开关 issue；重跑以前的某次定时运行也不改 issue，以最新一次定时同步为准。只有 `alert` 作业自己红（比如 GitHub 接口临时出错）的那次不算同步失败。
- 看原因：打开 issue 里的运行链接，点红色作业，日志里搜 `stage-failed`，`stage` 是卡在哪一步，`failure.code` 是原因。

报警只用本次运行自带的 `GITHUB_TOKEN`，作业级权限 `actions: read`（读运行记录）和 `issues: write`（开、改、关 issue），不引用 COS 凭据，不接外部服务。

## 网络不稳时（2026-10-04）

0.2.15 发布时，GitHub 的机器往 COS 上海整体只有 120～200 KB/s，网络还会整段断上几分钟：所有在传的分块一起卡住，再一起报响应头超时和 EPIPE。同步当时接在限 60 分钟的 publish 作业末尾，传到 Mac arm64 安装包就停了；手动补传第一次在核对 Intel 包时，一个 HEAD 等了 30 秒没回应就失败（读取当时不重试），第二次才传完。所以改了三处：同步拆成单独作业给足时间；读取和写入在断网时都等一等再试；可以选择开全球加速。

**等多久、试几次**（`scripts/cos-transfer-retry.cjs`）。每次等待一半固定、一半随机，一起失败的分块错开重连：

| 操作 | 最多次数 | 每次等待 | 失败前至少一共等 |
| --- | --- | --- | --- |
| 读取：HEAD、完整 GET 回读、读 latest | 12 | 1～2 秒起翻倍，封顶 30～60 秒 | 约 3.5 分钟 |
| 写入：Init、分块、可以重发的单次 PUT | 10 | 2.5～5 秒起翻倍，封顶 60～120 秒 | 约 5 分钟 |

只有超时、连接被重置/拒绝/中断、找不到路由（见上文分块那段的清单）、HTTP 429/5xx，以及分块请求上 COS 明确说是慢网络的 HTTP 400 才重试；只有分块请求会读 COS 的错误正文，所以单次 PUT 和读取遇到 HTTP 400 一律不重试。403、404、ENOTFOUND、证书错误、大小或摘要不符都是明确的答复，立即失败；ENOTFOUND 不重试，是为了地址写错时马上报错，不白等十几分钟。

**写入什么时候才重发**：分块和 Init 见上文。普通单次 PUT（小文件、清单）失败后先完整回读：不可变文件回读是 404、且失败属于上面那几类，才重发，`x-cos-forbid-overwrite` 保证晚到的第一次 PUT 不会被覆盖；可覆盖的 latest 指针回读到的总是旧内容，分不清这次 PUT 有没有到，所以只在连接根本没建立时重发。Complete 同理。

**断了怎么接着传**：同一次运行里，断网期间各分块等着，网恢复后接着传还没确认的分块，已经确认的不重传。整次运行失败后重跑（星芒正式发布要单独重跑 `cos-sync` 作业，见上文）：已经传好、完整回读核对过的文件跳过上传，中断的那个文件重新开一次分块上传。跨运行接着传分块要先列出已传的分块（ListParts），得给上传身份加权限，这次没有做。重试用完而失败时会中止本次分块会话；作业被取消或超时强停时来不及中止，正在传的那个文件会留下未完成的分块，下载地址里看不到它，但占存储。桶的生命周期规则可以定期清掉这类碎片，属于桶设置，要负责人自己决定。

**全球加速（可选，要在腾讯云控制台操作）**：

1. 腾讯云控制台 → 对象存储 → 存储桶列表 → `xingmang-downloads-1342302199` → 域名与传输管理 → 全球加速 → 编辑，打开后保存（菜单名以控制台为准）。加速的流量另外计费，以腾讯云价格页为准。
2. GitHub 仓库 Settings → Secrets and variables → Actions → Variables，新建 `XINGMANG_COS_ACCELERATE`，值填 `true`。这些 COS 工作流都会读它。
3. 打开后只有上传（Init、分块、Complete、Abort、PUT）走 `<桶名>.cos.accelerate.myqcloud.com`；完整回读核对、读 latest 和客户下载仍用原来的上海地址。签名方式、CAM 权限都不变，不用新建密钥。

要关掉，把变量删掉或改回 `false`。没开桶的全球加速就把变量设成 `true`，上传会被拒绝而失败，删掉变量重跑即可（推测：拒绝的具体错误码没有实测过）。加速域名能不能明显提速，只能等下一次真实发版看 `[manager-sync]` 的耗时。

## 校验、顺序与失败恢复

- HTTPS 源站固定白名单，拒绝重定向，响应体有大小上限及 header/body 超时。
- 上传显式指定 Content-Type，包括 MSIX 的 `application/vnd.ms-appx`，避免 COS 默认识别为 `text/plain`。
- 先保存版本文件，从客户下载的那个上海地址完整读回、核对大小和 SHA-256（带同步密钥签名，见下文「读回带凭证」）。Windows 官方包在上传前还需要有效系统签名。
- 所需文件全部验证通过后，最后更新固定 latest 索引。旧版本对象保留；拒绝版本倒退和不可变路径的内容冲突。
- 能覆盖写的只有 `scripts/cos-sync-utils.cjs` 里 `OVERWRITABLE_POINTER_KEYS` 名单上的清单，其余对象都带 `x-cos-forbid-overwrite`。新加同步作业要把它的清单加进这张名单：各作业自己的测试用假桶，碰不到这道检查，漏了只会在第一次真跑写清单时失败（Antigravity 命令行同步上线后连红四次就是这样，#2149）。`cos-sync-utils.test.cjs` 逐个找出带 `overwrite: true` 的同步脚本，用真的名单核它们的清单，漏了当场红。
- Codex 桌面端（`chatgpt/latest.json`）和 Windows 版 Grok（`xingmang/offline/grok/latest.json`）的索引带 `checkedAt`：这次同步问过官方、核对过的时间（ISO 8601，UTC）。包一个都没变也照样重写一次索引、只刷新它，大文件不下。Codex 一个作业只核自己那个平台，所以写在 `platforms` 下各条上，没跑或失败的平台留着它上一次的时间；Grok 一次核完两个芯片，写在顶层。客户端装最新版时，这个时间离桶回应的 `Date` 超过 24 小时（连着四次定时同步没成功）就不从桶里装（#1061 第 7 条），见下文「星芒客户端怎么用这两份清单」；没有这个时间的旧清单照旧用。所以同步停了（包括关掉 `XINGMANG_COS_SYNC_ENABLED`）一天以后，客户装这两样最新版会改走官方那几路，慢一些、可能要借加速，但不会装上旧版。连着两次定时同步失败就会开报警 issue（见「同步失败报警」），离这条线还有十来个小时。
- 同类工作流串行执行；切换前重读最新索引，发现变更则停止。人工 CLI 不应与 Actions 同时发布同类索引。本实现没有宣称普通 COS PUT 支持目标对象的条件写入/CAS。
- **切换前失败**：不会写 latest，可修复后重跑。
- **latest 写入结果未知**：先读取远端确认，不盲目覆盖或自动回滚；只有连接根本没建立时自动重发。工作流失败时，检查索引和运行日志后决定重跑。网络错误不证明远端写入没有发生。
- 关闭 `XINGMANG_COS_SYNC_ENABLED` 可以停止后续同步，不会删除已上传版本。

### 读回带凭证（2026-12-13 起，给存储桶上锁做准备）

yoyo 2026-12-13 定：存储桶最后要改成私有读，只留各份清单匿名可读，防止有人绕开星芒直接下安装包。以前同步作业的每一次读（上传前看桶里有没有、读上一份清单、上传后完整读回）都不带凭证，上锁当天所有同步都会在第一次读安装包时 403。所以现在：

- `createCosStore`（`scripts/cos-sync-utils.cjs`）读 `OVERWRITABLE_POINTER_KEYS` 那十份清单照旧不带凭证：客户端和教程站都这样读它们，上锁以后哪份清单漏进了私有，那一路同步开头读上一份清单就 403 停下、什么都不写，正好当报警。其余对象（安装包、许可、带版本号的候选清单）一律带同步密钥签名读：只签 `host`，每次尝试现算一份 30 分钟有效的签名，地址还是客户下载的那个上海地址（开了全球加速也一样）。所有同步作业，包括正式发布的 `cos-sync`、`cos-sync-api` 和手动导入，都走这一处，工作流不用改。
- `verify-chatgpt-cos-index.cjs` 只读 `chatgpt/latest.json`，照旧不带凭证。
- **同步密钥必须有读权限。** `cos-sync-policy.json` 本来就给了 `xingmang/*`、`chatgpt/*` 的 GetObject、HeadObject，上锁前要在腾讯云「访问管理 → 用户」里核一眼同步用的那个子用户，策略里这两项还在。桶还公开的时候核不出来：COS 对带签名的请求同时按这个子用户和按匿名各查一遍权限，有一边放行就放行（[访问策略评估流程](https://www.tencentcloud.com/document/product/436/35240)），所以没有读权限的密钥现在照样读得到。签名算错则不管桶公不公开都回 403，合进 main 以后同步照常变绿，只说明签名算对了。
- 上锁以后密钥读不了：第一次读（上传前那次 HEAD）就是 `http-status`、`HEAD`、`403`，不重试，什么都不写，日志里没有签名。补上权限重跑即可。

## 最新学习空间和安装教程接入

2026-10-03 核实的实际教程来源是独立仓库 `xufei5620/codex-tutorial-cn`，Learning Studio v5.6。两站管理工具教程分别位于 `https://docs-new.solov.cc/guide/manager`、`https://docs-sub.solov.cc/guide/manager`；原 `dl-landing/` 是旧注册下载页，不能作为新版学习空间的实现来源。

客户端的手动下载入口指向 `https://docs-new.solov.cc/guide/manager#download-installers`。新版教程按产品、系统和架构直接提供下载按钮，读取对应 COS 索引，提供管理工具、Codex 桌面端和 Claude 桌面端的下载直链。官方备用下载仅提供 Windows、Mac，并按索引里实际已提供的文件启用按钮；Codex Windows 许可与 MSIX 架构、版本对应，Mac 完整应用 ZIP 不称为 DMG；Claude MSIX 不需要该许可，Mac 的通用 DMG/PKG 不拆成虚构的独立架构包。

教程站使用已有 Cloudflare Pages 部署，三个同源路由 `/cos-download-index/*.json` 自 2026-10-03（教程站 #22）起是静态文件：教程站的 `sites` 工作流定时（写的每 6 小时，实际一天约 3 次）或手动运行时，从固定桶读三份公开 JSON、校验后写进两站再部署。不转发用户 Cookie、Authorization 或查询参数；请求和响应体均有上限。浏览器不需要 COS CORS 配置，下载文件直接来自 COS。

### 发布顺序

1. 先完成 COS 文件和三份索引上传，验证匿名访问、大小、类型与完整摘要。首次人工上传清单应与实际文件一致。
2. 在教程仓库验证两站真实构建、下载选择区和同源索引函数，再提交审查。该仓库 main 的既有工作流自动部署两个 Pages 项目；本仓不需要新增下载站 SSH 或 Nginx 配置。
3. 用户已授权完成检查后自行提交 PR 并合并，无需等待 Claude。合并时遵守仓库现有质量门禁；教程变更合并后分别验收两站的三组下载按钮，以及旧 `/guide/download` 路由的兼容跳转。
4. 教程入口上线后，再发布包含新手动下载地址的管理工具。随后启用 COS 同步工作流；后续版本只更新索引，教程按钮无需手工更换地址。

新版原有通用按钮曾取三个平台地址中的第一个，因此不能只把配置里的飞书 URL 分别换成安装包地址，否则 Mac 用户也会下载 Windows 包。新版接入按架构显式选择，通用入口定位下载选择区。

## 星芒客户端怎么用这两份清单

星芒在 Windows、Mac 上一键安装或更新 Codex 桌面端、Claude Desktop 时，先读 `chatgpt/latest.json` 或 `xingmang/offline/claude/latest.json`，从这个桶下同一个官方包；没走通才照旧走原来的路（Windows：Codex 是微软商店、OpenAI 官网，都没装上再回头用清单过期的桶；Claude 是系统自带的安装组件、Claude 官网；Mac：问官方的更新信息）。Windows 首页 Codex 桌面端的「可更新」也只看这份清单（2026-11-24 起，以前看的是第三方的国内镜像，已拿掉，见 `docs/RELEASING.md`「Codex Desktop 下载来源」）。代码在 `electron/desktop-package-bucket.ts`。

**只给有余额的账号下**（yoyo 2026-12-13）：桶里的安装包、程序包只在当前账号确认有余额时下（登录着、余额大于 $0 或有能用的订阅）；没登录、余额为 $0、一时读不到余额时客户端不碰桶里的包，照旧走上面说的官方那一路，各 `.json` 清单照旧读。同时星芒里没登录、余额为 $0 时根本不让点安装（`electron/install-account-gate.ts`）。这是客户端这一侧；桶本身目前仍是公开读，绕开星芒直接下的挡不住，要等桶改私有读。

**临时地址**（同一天定，桶上锁的准备）：客户端下桶里的安装包前，先拿当前登录的凭证向教程站上的小服务要这个文件的临时签名地址（星芒站那套包问 `https://docs-new.solov.cc/api/bucket-ticket`，历史站那套问 `https://docs-sub.solov.cc/api/bucket-ticket`，`electron/desktop-bucket-ticket.ts`），服务核过账号和余额才发，6 小时有效。约定在项目文件「存储桶上锁/临时地址服务约定.md」，服务端在教程仓库 codex-tutorial-cn。客户端这边：
- 服务回 401 / 402（没认出登录、余额为 $0）：这次不走桶，跟本机查出来的那种同一个处理。星芒站那套先续一次登录再问一次。
- 服务回 404、503、429、连不上、超时、回得不对：照旧用公开地址，5 分钟内不再问。所以服务、密钥、锁桶不用跟客户端版本排先后；桶上锁以后公开地址 403，各调用方自然换回官方那几路。
- 临时地址只认「桶 origin + 原 key + 签名查询串」，别的整个不认（`validateSignedDesktopBucketUrl`）；下载途中桶回 403（多半是过期）就重新要，一次下载最多重要 2 次。
- 各 `.json` 清单不要临时地址，上锁后也要一直匿名可读（存储桶策略里单独放行）。
- 凭证只在主进程里借给这一次请求（`realm-account-service.ts` 的 `withServiceAuthorization`），不过 IPC、不进日志，只发这两个写死的地址，拒绝重定向。

- 桶的地址写死在代码里，设置、环境变量、清单内容都改不了它。清单只指对象路径：路径必须和同步脚本写的样子一模一样，下载地址必须正好是桶地址加这个路径，跳转一律不跟。
- 客户端认的对象：Codex 是 `platforms` 下的 `windows-x64`、`windows-arm64`（MSIX）和 `macos-arm64`、`macos-x64`（完整应用 ZIP）；Claude 是 `files` 里的 `windows-x64`、`windows-arm64`（MSIX）和 `macos-pkg-universal`（通用 PKG：先用 `pkgutil --check-signature` 核安装包签名是 Anthropic 的 Developer ID Installer，再用 `pkgutil --expand-full` 只展开、不安装；DMG 不用）。每条要核的字段：路径、地址、大小、SHA-256、`contentType`/`type`、`verification`、版本号格式；Codex Windows 还要求 `windows.packageIdentity` 为 `OpenAI.Codex`、包版本不比 `windows.buildVersion` 新（另一架构先同步到新版时，这一架构还是上一版，照样从桶里装；0.2.21 及以前的客户端要求两者相等，这时不认这一条，改走原来的路）。
- 下载按清单的大小和 SHA-256 核对，下完再照官方那一路核包身份、发布者、签名（Windows 另要求包版本和清单一致；Mac 照旧核 bundle id、最低系统、Team ID 签名和 Gatekeeper）。
- 读不到清单、清单对不上、下得太慢（照当时的速度还要 10 分钟以上）、包对不上或核不过，都悄悄换回原来的路，客户看不出换了路，原因只写进运行日志（`desktop-bucket.fallback`）。下好、核过的包交给 Windows 却没装上时，也照旧走后面几路：商店、系统自带的安装组件和它不一定是同一种装法。客户点取消就停；取消了授权、Mac 上盘写满了照直说。
- 桶那一路国内直连，不接下载加速线路；只有退回官方那几路时才照旧接。
- Codex 更新时，桶里那一版不比本机新（桶是定时同步的，会晚一些）就不下，照旧走商店那几路。
- Codex（Windows、Mac 都算）那一条的 `checkedAt` 离桶回应的 `Date` 超过 24 小时（读不出 `Date` 才用本机时间），当作桶跟不上官网，照旧走原来的路（没写、读不出来的判断不了，照旧从桶里装，免得新同步跑起来之前所有人都被推去官方）：同步停了几天时桶里还是旧版，从桶里装会停在中间版本，提示「已更新」后界面仍显示有更新（#1061 第 7 条）。Claude、OpenCode 的同步还不写这个时间，这两份清单照旧不看。

改同步脚本时别改动上面这些字段的写法，改了客户端会全部退回原来的路（装得上，只是慢、费加速流量）。确实要改清单格式时，先改客户端认新旧两种，发版放量以后再改同步。

Codex 插件目录同理（`electron/codex-plugin-catalog-bucket.ts`）：客户在「插件 → 市场 → Codex」点「下载插件目录」时，先读 `xingmang/offline/codex-plugins/latest.json`。认的字段：`schemaVersion` 为 1、`product` 为 `codex-plugin-catalog`；`source` 的 `repository`、`ref`、40 位小写 `commit`；`artifact` 的 `key`（必须正好是上节那个路径）、`url`（桶地址加 `key`）、`bytes`、`sha256`、`contentType`（`application/gzip`）、`verification`（`github-commit-archive-manifests`）。下载按大小和 SHA-256 核，解开以后照 GitHub 那一份的规矩再核一遍，压缩包里的提交号还要和清单一致。读不到、对不上、太慢（过了头半分钟照当时速度还要 2 分钟以上，或者半分钟没收到数据）都悄悄改去 GitHub，原因只写进运行日志（`codex-plugin-catalog.bucket-fallback`）；只有改去 GitHub 时才借下载加速线路。

Windows 版 Grok（`electron/grok-bucket.ts`）：装 Grok 时先读 `xingmang/offline/grok/latest.json`。认的字段：`schemaVersion` 为 1、`product` 为 `grok-cli`；`stable.version`；`releases[]` 里每版的 `version` 和 `files[]`，每个文件的 `platformId`、`platform`（`windows`）、`architecture`、`key`（必须正好是上节那个路径）、`url`（桶地址加 `key`）、`bytes`、`sha256`、`contentType`（`application/octet-stream`）、`verification`（`windows-authenticode-xai`）。要装哪一版：点了名的（推荐版本、退回）桶里有就装它，比桶里的 stable 新或桶里没有就整个改去 xAI，由 xAI 那一路按真正的 stable 定；没点名（打开了「总是装最新版」）装桶里的 stable，但这是一次更新、桶里那一版又不比本机新时直接去 xAI，因为桶比 xAI 晚一个同步间隔；清单顶层的 `checkedAt` 离桶回应的 `Date` 超过 24 小时，也直接去 xAI，首次安装也一样（#1061 第 7 条；没写的旧清单照旧用）。点了名的不看这个时间：桶里那一版和 xAI 的是同一个文件。下载按大小和 SHA-256 核，下完照 xAI 那一份同一道签名核对（有效、xAI 的两张证书之一），一行没放宽。读不到、对不上、太慢、签名不对都悄悄改去 xAI，原因只写进运行日志（`grok-bucket.fallback`）；只有改去 xAI 时才借下载加速线路。

（2026-12-06 起星芒不再装 OpenCode，下面这段只是当时的做法。）Mac 版 OpenCode 和 Codex、Claude 桌面端走同一套（`electron/desktop-package-bucket.ts` 的 `files` 清单）：认 `xingmang/offline/opencode/latest.json` 的 `schemaVersion` 1、`product` `opencode-desktop`、`files` 里的 `macos-arm64`、`macos-x64`（`kind` `app-archive`、`format` `tar.gz`、`type` `application/gzip`、`verification` `macos-developer-id-notarized`）。下完解开以后照 GitHub 那一路核 bundle id、最低系统、Team ID 签名和 Gatekeeper；没走通悄悄改去 GitHub（`desktop-bucket.fallback`），只有改去 GitHub 时才借加速。

Antigravity 桌面端也走这一套：Windows 认 `xingmang/offline/antigravity-desktop/windows.json` 的 `windows-x64`、`windows-arm64`（`kind` `installer`、`format` `exe`、`type` `application/octet-stream`、`verification` `windows-authenticode-google`），Mac 认 `macos.json` 的 `macos-arm64`、`macos-x64`（`kind` `app-archive`、`format` `zip`、`type` `application/zip`、`verification` `macos-developer-id-notarized`），Mac 按这台机器的芯片挑（Rosetta 下打开的星芒也拿 Apple 芯片那份，跟谷歌那一路一样）。下完照谷歌那一路核：Windows 核谷歌的 Authenticode 签名再运行（`electron/antigravity-desktop-windows.ts`），Mac 核 bundle id、最低系统、Team ID 签名和 Gatekeeper。这两份清单的 `checkedAt` 跟 Codex 一样看：离桶回应的 `Date` 超过 24 小时就先问谷歌，谷歌不通再用桶里那份；没走通都改去谷歌，原因只进运行日志（`antigravity.desktop.bucket-fallback`）。

## 本次范围

这里建立自动存储、手动文件下载和下载页安装教程流程。星芒客户端一键安装两个桌面端时先读这里的官方包清单（见上一节）；客户端的自动更新源、R2 发布与回滚流程继续使用既有配置（Codex 桌面端原来的第三方国内镜像 2026-11-24 已拿掉）。

COS 的独立星芒下载索引本身仍只往新版本走，不跟随 R2 的撤回、回滚和维护状态。教程下载页从 2026-10-10 起跟着撤回名单走（#961）：`sites` 每次生成星芒那份清单前，先读 R2 上的 `service-status.json`；某个平台的当前版本被撤回时，改给 `history` 里最新的、没被撤回也不低于最低版本的旧版，一个都没有就不提供这个平台，三个平台都没有时显示「准备中」。读不到撤回名单时整次运行失败，两站保持上一次部署。维护提示和分批放量不影响下载页。撤回或回退以后点一次 `sites` 才立即生效，步骤见 `docs/SERVICE-STATUS.md`「坏版本回退」。

在把 COS 索引作为客户端自动更新源之前，必须补齐这些控制和客户端源白名单，并在无微软商店环境验收安装。对象下载测试不等于安装成功，也不代表全国不同运营商的速度。

## 参考

- [GitHub token 的工作流触发限制](https://docs.github.com/en/actions/concepts/security/github_token#when-github_token-triggers-workflow-runs)
- [COS 请求签名](https://cloud.tencent.com/document/product/436/7778)
- [COS PUT Object](https://cloud.tencent.com/document/product/436/7749)
- [COS 权限管理](https://cloud.tencent.com/document/product/436/56637)
- [OpenAI Windows 离线部署](https://learn.chatgpt.com/docs/enterprise/windows-deployment)
- [Claude Windows 离线部署](https://support.claude.com/en/articles/12622703-deploy-claude-desktop-for-windows)
- [Claude Linux 桌面端](https://code.claude.com/docs/en/desktop-linux)
