# M0-04 存储与 I8 契约

**状态**　依据 [任务板 #2562](https://github.com/xufei5620/xingmang-ai-manager/issues/2562)、[冻结规格](https://github.com/xufei5620/xingmang-ai-manager/blob/99b53f10983975ffb56edfb83d27aa95dd511b39/docs/XINGMANG-AI-1.0-SPEC.md) §2.1、§2.4–2.5、§6.2–6.3、§7.3、§8.1 及 §8.3，并已同步 **Linux 版定案（`M0-13` `#2615`、`08` 两批发布 `#2625`）**、**客户自带 DeepSeek 密钥边界（`M0-14` `#2618`、`M1-04a` `#2633`、`#8013421583`）** 与 **1.0 取消花费上限改用三条无金额防失控护栏（[`#8039116539`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8039116539)）**。「现状」取自 `v1-orca`（含已合入 `M1-04a` `#2633` 的 Harness 存储实现 `electron/harness-account-store.ts`、`electron/harness-directories.ts`）。§4 的互读格式对齐[经典版 0.2.28 候选实现 `b141ea46`](https://github.com/xufei5620/xingmang-ai-manager/blob/b141ea46322c397714de3872263ecd1f173fcce8/docs/ROLLBACK-0.2.28.md) 和 [08 §1](08-upgrade-and-rollback-sop.md)。1.0 其余写入端、§6 新格式及全部验收用例均为实施契约，尚待实现与验证。

**三条边界**　工作台运行数据归星芒管理。每个账号只有一个可写媒体根。升级不搬旧库，只有用户更改 **1.0 媒体目录** 时才默认搬家。

## 1. 谁能打开哪一份数据

星芒主进程从已登录且符合当前安装包的账号快照取值，按 [realm-account.ts](../../electron/realm-account.ts) 的 `accountRealms` 和 `requireRealmUserId` 校验。存盘的 `userId` 是无前导零的正安全整数十进制字符串。缺值、越界、站点与账号域不符均停止，禁止用默认站补齐。

| 安装包 | `siteId` | `realmId` | 同号示例，均相对于同一个 `customRoot` |
| --- | --- | --- | --- |
| xm | `solov` | `xm-account` | `xm-account/user-7/` |
| api | `solov-api` | `api-account` | `api-account/user-7/` |

旧 **站点标识** `sub2api` 仅按 `realmForExplicitSite` 兼容读取为 `xm-account`。不能用后端名称、线路、显示名或包名推断数据归属。**Linux 边界**：沿用 `0.2.27` 现状，Linux 版暂只出星芒站（`xm` / `solov` / `xm-account`）的 `.deb`（`x64` 与 `arm64`），不出 `api` 站包（拒绝 `XINGMANG_PACKAGE_SITE=api`）。Linux 系统密钥环不可用或为 `basic_text` 明文后端时，登录与遥控凭据降级为 `'session-only'` 主进程内存态（退出重登、绝不明文伪加密落盘，原有数据文件保持原样）。

- **持久化归属**用 `(siteId, userId)`。项目、草稿、媒体、索引、设备偏好、工作台会话和恢复记录均按该键分区。重登同账号可读回，目录不带会话版本。
- **执行租约**用 `(siteId, userId, sessionRevision)`，版本取自主进程 `getSessionRevision()`，只在本进程有效。接收请求时冻结，出队、每次异步返回、打开文件、最终提交及向窗口回传前都与当前租约核对。旧窗口的请求还要核对原发送窗口和页面。不得在执行时重新取号替换原租约，重启不反序列化旧授权。
- **换号或退出**先关入口，撤销排队任务、审批、延时回调、预览句柄和副窗口恢复。写入提交与切换共用串行区，已进入提交的先收尾，再交接身份。关闭旧账号文件句柄并释放其 `.canvas.lock`，清空视图、订阅与缓存，按新账号重载 `device_preferences`。重登 A 也须重新授权。仅切换工作台两种模式时保留当前草稿和租约。

## 2. 目录与主进程职责

`userData` 沿用星芒原有应用目录、Windows 的 ASCII 应用目录名，以及 Linux 的实际 `userData` 目录（默认示例 `~/.config/xingmang-ai-manager`，支持自定义配置目录，不得在默认目录另建一套；托管 Node/CLI 在 `${XDG_DATA_HOME:-~/.local/share}/XingMangAI`，Grok CLI 在 `~/.grok/bin`；禁止 `root`/`SUDO_UID`/`PKEXEC_UID` 运行及 `--no-sandbox`）。禁止全局改根。以下 `<owner>` 统一展开为 `<realmId>/user-<userId>`，`<customRoot>` 指用户确认的**实际专属目录**。

| 位置 | 可存内容与访问者 |
| --- | --- |
| `userData/orca/<owner>/` | 星芒主进程给工作台注入此根。收拢 `orca-data.json`、`orca-profile-index.json`、`profiles/`、`ai-vault/`、会话、内嵌工具运行目录和守护进程状态。子进程沿用隔离目录，未登录不启动守护进程。 |
| `userData/orca/<owner>/harness/<source>/` | 主进程 `electron/harness-directories.ts` 按 `(siteId, userId, source)` 隔离注入的 `DSH_HOME`（`source` 为 `'xingmang-account'` 或 `'customer-own-credential'`）；禁放 `.env` 与 `.credentials.yaml`，仅经 `--patch session-persistence.patch.json` 共享 JSONL 对话历史目录（`$DSH_HOME/sessions` 或 `~/.dsh/sessions`），不读写客户原有 Harness 密钥、设置和服务商配置。 |
| `userData/harness-accounts/v1/<owner>/account.dat` | 主进程 `electron/harness-account-store.ts` 专用，经 `safeStorage` 加密保存当前账号的 DeepSeek Harness 来源选择与**客户自己的 DeepSeek 密钥**及 `revision`（上限 64 KiB、受 I8 保护、不随媒体搬家；Linux 无可用密钥环时拒绝明文落盘）。 |
| `userData/media-roots/v1/<owner>/` | 主进程专用的 `roots.json`、上个完整版本、搬家事务日志 `transaction.json` 和按设备隔离的 `device_preferences`。 |
| `<customRoot>/.xingmang-media-root.json` | 整个根的身份标记，多账号共用。 |
| `<customRoot>/<realmId>/user-<userId>/` | 下称账号子根。含 `projects/`、`drafts/`、`assets/`、`copies/v1/`、`recovered/v1/`、`manifest.json`、`objects/v1/` 和写锁 `.canvas.lock`。1.0 新请求及暂存件另用 §6 的 `requests/v1/` 和 `stash/v1/`。 |
| `userData/recovery-inbox/v1/<realmId>/user-<userId>/` | 下称收件箱。只存 §4 的跨版本接管状态、交付回执和锁。交付文件位于账号子根的 `recovered/v1/<deliveryId>/`。 |
| `userData/budget/v1/<owner>/`、`userData/cloud-configs/v1/<siteId>/` | 分别存 §6 的 **1.0 请求防重 / 事后实际净额记录与三条无金额防失控运行状态**（1.0 已取消金额上限与花前预留）及本站公共签名配置，均不随媒体搬家。 |

工作台不得探测、导入或改写原版 `~/.orca`，不得把自身文件平铺到 `userData`。内嵌工具不得在外部 CLI 根创建文件或目录，即使目标原来为空。工作区文件、用户明示接管的外部 CLI 配置及另行选择的共享模型目录各按自己的授权处理，均不随媒体搬家。工作台会话持久保留三类来源之一：**`(xm-managed, siteId, userId)`**（星芒当前账号）、**`(customer-own-deepseek, siteId, userId)`**（客户自己的 DeepSeek 密钥，对应主进程 `customer-own-credential`，仅可用于 DeepSeek Harness、由 DeepSeek 收费、不扣星芒余额且不生成星芒扣费记录，两种来源间不自动切换）或 **`official`**（官方账号），换站/换号不改绑；另有「更多工具」使用该工具自有账号、不注入星芒凭据。对旧版 Codex「DeepSeek 开放平台」自带密钥迁移（`#8013421583`）：升级不自动写入且不改 `xingmang-config-deepseek.toml`，仅同时满足 `isOwnCodexDeepSeekEntry`、`ToolConfigOwnershipStore.read('codex', ...) === 'manual'`、弹框仅展示密钥尾号与接收账号并经客户确认（明文不出主进程守 I3）、写前复读 `toolConfigIdentity` 与账号未变四条时，才写入 `userData/harness-accounts/v1/<owner>/account.dat`，搬密钥不改 Codex 文件。

画布的四个视图经隔离宿主桥访问同一个主进程存储服务。禁用上游 IndexedDB 持久化和明文 HTTP 存储服务，不能直接用单工作区 `FsStorage` 处理多个账号。主进程检查发送方、字段白名单、租约和对象归属，按编号解析文件。画布只拿必要数据和受限资源句柄，拿不到密钥、任意路径读写能力或 `window.xingmang`。目录由原生选择框交给主进程，保留既有系统拖放边界，不加渲染层绝对路径通道。日志和诊断剔除路径、正文及凭据。

## 3. 首选目录与 I8 校验

首次使用在 Windows 推荐**可用空间最大的本地内置非 C 盘**，登录后自动在那里建好专属目录，并告诉用户放在哪、可以更换，不等用户选择才取旧作品；没有合格盘时说明原因并允许手选合规的系统盘目录。macOS 按本地内置卷和可用空间推荐。**Linux 推荐可用空间足够且合规的本机持久化挂载点或用户数据目录（无独立挂载分区时允许手选合规家目录子目录）**。推荐、手选、重连和搬家共用以下规则，硬性拒绝优先于提醒。

| 选择 | 行为 |
| --- | --- |
| 盘根或卷根 | 自动追加 `星芒AI素材` 专属子目录，展示最终位置，不在盘根铺文件（Linux 独立本机持久化挂载点同理）。 |
| U 盘、移动硬盘 / 可移动介质 | 硬拦截。结合实际卷、设备总线及内置属性判断（Linux 核查块设备/可移动属性），外接盘即使报告「固定」也拒绝。不能确认设备类型时不启用。 |
| 百度网盘、OneDrive、iCloud 等同步目录 | 告知同步、冲突和占用风险，明确确认后才继续。链接、重解析点等拒绝项不可用确认绕过。 |
| 桌面、文档实际仍在系统盘（C 盘 / Linux 系统根无独立数据盘） | 温和提醒仍占系统盘空间或确认当前可用容量，允许继续或重选。 |

**每次接入与读写均复核**，覆盖根标记、锁、临时文件、清单、旧库预览、搬家源和目标、恢复、导出及 Harness 隔离目录。

1. 对原始绝对路径逐级检查到目标，拒绝网络共享/网络文件系统（Windows UNC/映射盘、macOS 远程挂载、Linux NFS/SMB/CIFS/SSHFS/FUSE 远程挂载）、只读挂载、设备路径、符号链接、目录联接和其他重解析点。创建前检查父目录，创建后复验路径与实际卷。现有 [safe-local-data.ts](../../electron/safe-local-data.ts) 会先走 `resolveRelocatedPath`，新媒体根与 `harness-directories.ts`（显式 `DSH_HOME`）须严查实目录，不能套用「C 盘搬家」联接例外。
2. 在规范化目录和实际文件身份上核对包含关系。拒绝新旧根互相嵌套、与历史库或应用数据区重叠、指向另一账号子树及大小写或别名造成的重叠。重复选择当前根不搬，同一合法根允许不同账号各用自己的子树。
3. 清单相对路径从账号子根起算，只收约定子目录和合法段。拒绝绝对路径、空段、点段、反斜杠、盘符、备用数据流及越界。用 `assertNoReparseComponents`、`bounded-directory`、[bounded-file.ts](../../electron/bounded-file.ts) 限制目录项、单文件及累计字节。只收 `nlink === 1` 的普通文件，拒绝多硬链。打开后以 `fstat` 复核，读取前后比对路径、设备、文件身份、大小与时间，变化即中止。
4. 写入经 `safe-local-data` 与有界复制原语，独占创建同目录临时文件并刷盘，复核父目录与目标后原子提交，读回校验。新对象不覆盖同名文件，更新须匹配预期版本并保留可恢复前版。权限、空间、锁或校验失败明确报错，不改存其他盘。新付费请求须同时通过输出目录试写和 `unconfirmed` 记录持久化，任一失败生成 `POST = 0`。已有在途记录不因空间不足被淘汰或重发。

## 4. 根身份、切换和只读回退

### 4.1 两版互读的根表与对象

按[经典版根表与对象读取器](https://github.com/xufei5620/xingmang-ai-manager/blob/b141ea46322c397714de3872263ecd1f173fcce8/electron/recovery-media-root.ts) 写入。§4.1、§4.2 的共享 JSON 每份最多 64 KiB，严格 UTF-8，表列字段逐一必填，拒绝重复键、多余字段、错型及未知版本。`version` 固定为数字 `1`，`generation`、`revision`、`bytes` 为正安全整数，`rootId`、`deliveryId`、`attemptId` 是规范小写 UUID v4。归属按 §1，摘要为 64 位小写十六进制 SHA-256。新版私有索引、提交凭据和历史版本另存，不能塞入共享文件。

| 位置 | 字段与约束 |
| --- | --- |
| `<customRoot>/.xingmang-media-root.json` | 仅 `version, rootId`。在空专属目录独占创建，已有合法标记沿用。非空无标记或标记损坏不覆盖、不认领。 |
| `userData/media-roots/v1/<owner>/roots.json` | `version, siteId, userId, generation, activeRootId, fallbackRootIds, locations`。回退数组按最近使用在前去重，排除活动根。仅第 1 代为空，代次始终大于数组长度。`locations` 对上述每个根恰有一项 `{rootId, volumeId, pathHint}`。超限停搬，不截断。 |
| `<customRoot>/<owner>/manifest.json` | 仅 `version, siteId, userId, rootId, generation, predecessorRootIds`。预建同卷 `objects/v1/`。活动根代次与根表一致，前序根数组与 `fallbackRootIds` 逐项同序相等。回退根代次须更早。每份的前序根均已登记、互异、排除自身，数量小于其代次。 |
| 账号子根 `objects/v1/<前两位>/<deliveryId>.json` | `version, siteId, userId, rootId, generation, objectId, revision, relativePath, bytes, sha256, deleted, source`。分片取交付号前两个字符。根及代次取所在清单。`objectId = deliveryId`。经典版只认 `revision = 1`、`deleted = false`，不得伴有 `.<deliveryId>.json.bak`。发布只补缺行，已存在须整行一致。 |
| 账号子根 `recovered/v1/<deliveryId>/` | 同目录只认本次 `<attemptId>.part` 或正式件 `asset.<ext>`。索引的 `relativePath` 固定为 `recovered/v1/<deliveryId>/asset.<ext>`，与回执的路径、实盘字节数和摘要相符。图仅 `png`、`jpg`、`webp`，上限 64 MiB。视频仅 `mp4`，上限 512 MiB。另遵守来源的更小上限。 |

`volumeId` 取 `String(fs.lstatSync(customRoot, { bigint: true }).dev)`，仅 0 或无前导零的 1–20 位十进制字符串。`pathHint` 从卷根或持久化挂载根起算，用 `/` 分隔，长度 ≤4096、每段 1–255。遵守 §3 及读取器 `validHint`，禁设备保留名、尾点或空格、账号域目录段。Windows 对应内置盘符根，经典版 macOS 仅识别内置 Data 卷，Linux 对应已校验的本机持久化文件系统（拒绝网络挂载与移动介质），按逻辑 `/` 算相对位置。选根时即验证回退端能重新定位。

同一交付跨根复制只更新所在根、代次和 `source`。当所在根等于最初回执的 `asset.rootId` 时（含迁回）写 `source = null`，否则写最初回执的 `{rootId, relativePath}`，该根须在本清单前序列表中。不得改写回执或把中间根当来源。删除标志、其他修订、遗留对象备份或证据不一致均停止找回，禁止修成可交付行。

### 4.2 收件箱、锁与原子交接

首次接管在同级暂存目录 `.user-<userId>.<UUID>.takeover/` 里建 `records/`、全量盘点登记并写好 `active` 的 `state.json`，各自刷盘后一次改名启用（`electron/recovery-takeover.ts`）。改名前断电，账号仍由旧流程管，下次重来；改名后就是完整的一份，正常不会出现半份收件箱。遇到已有的 `scanning` 仍要中断续扫，只有目录无有效状态、只有媒体根表而缺收件箱等异常均待核对。按 [08 §1](08-upgrade-and-rollback-sop.md) 和 [v1 解析器](https://github.com/xufei5620/xingmang-ai-manager/blob/b141ea46322c397714de3872263ecd1f173fcce8/electron/recovery-inbox-v1.ts) 双向校验。

- 状态含 `version, siteId, userId, revision, updatedAt, phase`。交付回执 `records/<前两位>/<deliveryId>.json` 在这六项外必含 `deliveryId, source, taskId, requestId, projectId, imageSha256, reason, attempt, asset`，空值写 `null`。`updatedAt` 为可往返的 UTC 毫秒 ISO 时间，修订号从 1 逐次加 1。交付号只分配一次，取前两位分片，始终与文件名一致。
- `stashed-image` 只填图片摘要，任务、请求和项目号均为空。`canvas-video`、`chat-video` 的图片摘要为空。视频无任务号须有合法请求号，保持 `pending`，`attempt` 为空且 `reason` 非空。按账号分别对图片摘要、视频任务号和 `(source, projectId, requestId)` 非空别名查重。`reason` 正常为 `null`，其余 `unconfirmed`、`conflict`、`unavailable`、`invalid` 均保留待核对。不得存入凭据、临时 URL、正文、绝对路径或会话版本。
- 两版统一用 [tryRecoveryLock](https://github.com/xufei5620/xingmang-ai-manager/blob/b141ea46322c397714de3872263ecd1f173fcce8/electron/recovery-lock.ts) 的 SQLite 排他事务。三种锁为 `<customRoot>/<owner>/.canvas.lock`、`userData/recovery-inbox/v1/<owner>/.inbox.lock`、`userData/recovery-inbox/v1/<owner>/attempts/<attemptId>.lock`。常驻单链接空文件，拒绝旁置 `-journal`、`-wal`、`-shm`。同进程互斥，连接超时为 0，禁扩展，依次执行 `PRAGMA journal_mode=MEMORY`、`PRAGMA cache_spill=OFF`、`BEGIN EXCLUSIVE`、`PRAGMA user_version=0`。持连接至关闭回滚，不提交、不另开文件描述符、不换文件。进程退出由系统释放，遇忙返回处理中，不按文件年龄抢锁。
- [原子写](https://github.com/xufei5620/xingmang-ai-manager/blob/b141ea46322c397714de3872263ecd1f173fcce8/electron/recovery-files.ts)使用同目录 `.<目标文件名>.<UUID v4>.tmp` 独占写、刷盘、读回。首次创建禁止覆盖。状态和回执更新核对原字节、修订和身份，先原子备份为 `.<文件名>.bak` 再原子替换主件，备份只允许同笔的紧邻前版或与主件字节相同。扫描校验分片、命名、类型、单链接和大小后跳过合法暂存，不升格、不删除。仅余暂存或备份时不能据此推断未提交或分配新交付号。

[取件和发布](https://github.com/xufei5620/xingmang-ai-manager/blob/b141ea46322c397714de3872263ecd1f173fcce8/electron/recovery-delivery.ts)按下列顺序执行，旧任务全程新增生成 `POST = 0`。

1. 仅盘点可单取收件箱锁。写作品先取活动账号子根锁，再取收件箱锁。核验租约、活动根、状态和回执，登记 `pending`（`asset = null`）及 `attempt = {attemptId, rootId, generation}` 后取尝试锁。释放两把账号锁，取件只持尝试锁。视频独占创建 `<attemptId>.part`，限量写入并刷盘。图片先读取并核实原图。轮询等待不占账号锁。旧库已有可证成片直接登记 `delivered` 和 `{origin:"legacy", assetId, bytes, sha256}`，只读定位。
2. 同序重取账号锁，复核原尝试、代次和修订。图片此时独占写入临时件并刷盘。两类文件都核实真实格式、大小和摘要，先提交 `prepared` 及 `asset = {origin:"media", rootId, relativePath, bytes, sha256}`，其中根须匹配尝试、图片摘要须匹配原件。再按 `publishExclusive` 在同目录独占建链接，核对同一文件、移除临时名并复验单链接，禁止覆盖。复核正式件后补对象行，最后提交 `delivered` 并清空 `attempt`。各步分别持久化，不假设跨卷原子性。
3. 恢复仍按原顺序非阻塞取锁。`pending` 且无阻塞原因、无对象条目时，先核对旧尝试的根和代次并取得其锁（如有）。目录缺失或为空可直接登记新尝试。若仅有归属明确的原尝试 `.part`，先收回该件再登记。沿用原任务和交付号，持新尝试锁后再释放旧锁。`prepared` 仅有匹配临时件且无对象行则继续发布，已有匹配正式件只补缺行和回执。`delivered` 只读核对。两名并存、多链接、占用或证据不足不动原件。不能靠缺行再次下载已发布的成品。

### 4.3 搬家提交与恢复

搬家日志 `userData/media-roots/v1/<owner>/transaction.json` 由 1.0 维护，含 `version, transactionId, siteId, userId, fromRootId, toRootId, expectedGeneration, phase`、清单摘要及分片进度。**经典版发现该文件即暂停发布**，1.0 仅在完成或核实撤销本次事务后才移除它。

实现见 `electron/media-root-move.ts`，有四处定得比下面更细：

- **整份在旁边建好再改名**。新账号子根在 `<目标根>/<realmId>/.user-<userId>.<事务号>.move/` 里建完，清单、对象行、文件齐全并核对后，一次改名成 `user-<userId>`。选回用过的根时，那里原来的内容先整份改名为 `.user-<userId>.<事务号>.previous/`，不合并、不删除，撤销时原样换回。
- **锁只在准备和提交时占**。复制期间靠搬家日志让两版都暂停写入，另有 `userData/media-roots/v1/<owner>/.move.lock` 防止同一账号同时搬两次；提交前重取源根锁，逐件比对源文件身份、大小和时间，有变化就停。
- **失败当场退回**。空间不足、哈希不符、取消都立即清掉本次暂存、移除日志，原文件夹马上可用。断电或切号来不及清理的，下次登录：已切换的自动补齐凭据，没切换的请客户选继续或取消。
- **搬家清单**在新账号子根的 `moves/v1/<事务号>/`：`files-*.json` 逐件列路径、大小和摘要，`move.json` 记两端、代次、前序根位置和总摘要，`commit.json` 是切换后补的提交凭据。

首次启用也按下列提交顺序创建第 1 代根表，来源为空，回退栈为空。若已有本账号数据，先走重连核验，不创建空表覆盖。标记只识别目录，不能代替登录或授予读写权限。

**用户确认换目录后，默认校验搬家。** 同盘和跨盘都保留源文件，不能直接跨卷改名或先删后拷。

1. **准备**。按账号暂停新写入并排空已接纳写入。按根标识固定顺序取源、目标账号的 `.canvas.lock`，再取本账号 `.inbox.lock`。按 §4.2 逐笔非阻塞取得旧尝试锁。`pending` 有旧尝试时先查明无对象条目和正式件，目录为空或不存在时无需删件，有临时件仅可收回该尝试唯一合法的 `.part`。仍持锁时以新修订写回 `attempt = null` 并读回核实，避免续取引用旧根代次。`prepared` 即便只剩匹配临时件也要在原根完成至 `delivered`。证据不足、盘点未完或仍有占用时不切根。核对两端身份、可用容量、当前代次和目标冲突，记 `prepared`，暂停交付。列出本账号已提交对象、导出副本、恢复文件、§6 的全部请求记录和已核实的实盘暂存件，不复制锁、未发布临时文件或其他账号数据。
2. **复制**。按清单分批独占复制到目标卷的事务暂存区，逐件对比源与目的的字节数和 SHA-256，重查源未变，最后核对总数、总字节及清单摘要。搬家也传递删除标志。用户明确选回旧根时，先把旧代次元数据留在独立事务区，已核实的相同作品可复用，按新代次重建清单和对象行，不给对象行留 `.bak`。切换前撤销须恢复目标原代次。遇同名异内容、源变动、空间不足或取消时保留原根表，未提交内容不进入作品列表。
3. **提交**。先在目标卷刷盘文件、按 §4.1 生成的新代次清单及对象行、独立的不可变搬家清单，日志记 `verified`。复核租约、锁、两端标记和代次。仅当根表仍是原版本，原子写入新根表并将代次加一，从只读栈移除目标根、把旧主根压入栈顶。**根表替换是唯一切换点**。读回相符后在目标账号子根另存提交凭据（事务号、代次、搬家清单摘要），结束事务，再释放源锁并开放新根写入。旧代次排队的写入作废。
4. **断电重启**。先核对根表、日志和目标清单。仍指向原代次则只认原根，重新确认后方可复验续搬。已指向新代次且摘要匹配则补齐提交凭据，不重复复制。状态矛盾、两份根表均无法验证或目标缺失时暂停写入并提示重新定位，不擅自改回旧盘。只清理可证明属于本事务且未发布的临时项。

**读作品**先核验活动索引，仅活动文件缺失才按栈只读查找同一版本。跨版本交付要求活动根和候选根各有符合 §4.1 的对象行，按原始回执核对两边的来源、归属、路径、字节数及摘要，返回前再查活动行和文件身份。活动行缺失、已删除、冲突或文件损坏都停止回退。回退根不试写、不建锁、不修索引，也不自动转为写根。

**重装或盘符漂移**时，先用已登记卷及相对位置找候选，必要时让用户从原生框重新选根。按 I8 重验根标记、账号清单和提交凭据。根表丢失时只从已核验的本账号提交链恢复，明确确认后重建根表。原盘符被别盘占用、同一标识出现两份、链分叉或缺少最新代次证明时仅提供已验证内容的只读核对。离线根保留在栈中，禁止按空库初始化。

`volumeId` 只当线索。Linux 上同一块盘的设备号每次开机可能不同，换盘、克隆后也会变，所以登录时活动根按卷号找不到，就在本机内置卷的同一相对位置查标记和账号清单，**恰好一处全部相符**才更新根表里的卷号，代次和顺序不变（`electron/media-root-find.ts`）。

## 5. 历史保险箱和文件关联

**现状**　[旧域路径](../../electron/realm-data-roots.ts) 对星芒账号沿用原根，历史账号在原根下多一层 `realms/api-account/`（Linux 实际以 `userData` 为准，默认示例 `~/.config/xingmang-ai-manager`，若用户指定自定义配置目录则全程沿用该目录、不得另建默认目录）。旧项目按该域的 `canvas-projects/user-<userId>/` 查，作品按旧输出根 `XingmangAI/` 或项目绑定目录查。聊天和剪辑分别在 `userData/chat-history/`、`userData/video-projects/`，按各自旧作用域规则定位。不得拿 1.0 路径公式套旧库。

- **零写入预览**。独立只读解析器按原账号和旧索引读取，校验作用域、对象类型和大小。已清空的聊天保持为空，损坏或缺失项显示占位。不得调用会更新 `lastOpenedAt` 的 `CanvasProjectStore.open()`、会隔离坏文件的 `AiVideoTaskStore.read()/list()`、`forgetLegacyHistory()` 或双击导入器。旧视频关联项目缺失也不补建，不显示「片段合成」，新媒体「添加到画布」仅写新库。
- **显式导出**。用户点击「导出副本到新位置」并确认目标账号及位置后，在 `<customRoot>/<realmId>/user-<userId>/copies/v1/<copyId>/` 生成独立副本。主进程分配新编号，校验并复制所选内容与所属素材，重建相对引用，全部验证后才登记新对象。取消或失败不登记，原件始终不改。
- **启动和卸载**。停用 [旧启动流程](../../electron/bootstrap/ai-services.ts) 对旧库的试写和 `migrateLegacyAiOutput`。现状 [卸载清理](../../electron/uninstall-cleanup.ts) 的 `clearLoginAndChatRecords` 会连带清理聊天。1.0 须拆开，清登录不能删除历史数据。保护 `canvas-projects/`、`XingmangAI/`、`星芒画布/`、项目自选目录、聊天及剪辑文件、旧本地存储、在途目录、根表、全部媒体根和恢复记录。
- **在途恢复**。`ai-unsaved-images/`、`canvas-video-tasks/`、`chat-video-tasks/` 均按旧域根和 `user-<userId>/` 只读接收。仅原账号按 08 续查和交付，不写回旧工程，不增加生成请求。

**文件关联**若保留，冷启动参数、Windows `second-instance`、Linux `second-instance`（`.xingcanvas` 注册为 `application/x-xingcanvas`）和 macOS `open-file` 共用以下入口。现状 [前置收件箱](../../electron/canvas-project-file-launch.ts) 只留最后一个文件，[后置队列](../../electron/canvas-window.ts) 排到执行时再取账号，两处都要替换。

1. 系统事件到达时只做参数校验。已登录立即冻结租约，主进程内存按到达顺序保存每份不同文件的路径、事件号、到期时间及租约。未登录或恢复中只暂存未绑定事件，不读文件。登录后逐份明确确认目标账号，确认时绑定该次租约。取消、超时、确认期间切号或重启均作废。
2. 出队先验租约，再按 I8 有界读取 `.xingcanvas`。沿用 [旧包解析上限](../../electron/canvas-project-package.ts)，包 96 MiB、工作流 20 MiB、最多 64 件素材、单件 64 MiB。核对文件类型和内嵌资产摘要，不跟随包内外部路径。默认只读预览，显式另存另走上面的导出步骤。
3. 任一租约失效立即中止在读项、丢弃迟到结果、清空其余旧项和预览，禁止向新窗口投递。A→B→A 也不能重新绑定旧队列。

## 6. 1.0 新请求、无金额防失控账本与签名缓存（O-05-03）

本节定义 [05 §2、§7](05-cloud-configs-schema.md) 和 [06 §2.3](06-mcp-and-remote-control.md) 的落盘契约。**1.0 新单与 §4 的旧单回执分开**。回退经典版时保留本节目录，不塞进旧任务表或经典版 `*-after-takeover` 队列。再升级后由原账号续查。清登录、换号、卸载不清除待核对记录、暂存作品和事后实际净额/防失控账本证据。

### 6.1 付费请求与实盘暂存

每个生成请求一份 `<customRoot>/<owner>/requests/v1/<projectId>/<前两位>/<requestId>.json`，分片取本地请求号前两位。§6.1、§6.2 的记录均为严格 UTF-8 JSON，每份 ≤64 KiB，按 §3 刷盘、原子提交、读回。必含 `version=1, siteId, userId, revision, updatedAt`，沿用 §4 的类型和修订规则。两边以 `(siteId, userId, projectId, requestId)` 唯一关联，项目和本地请求用主进程分配的规范小写 UUID v4。无项目入口分配独立本地作用域号。未知版本、破损、重复、字段越界或路径不符则保留原件待核对，不按空记录处理。客户自己的 DeepSeek 密钥会话（`customer-own-deepseek`）不写星芒扣费记录。

| 请求其余字段 | 含义 |
| --- | --- |
| `projectId, requestId, operationId, createdAt, phase` | `operationId` 标识原节点或操作，重启后仍能拦截同一待核对操作的重复提交。时间为 UTC 毫秒 ISO。`phase` 从 `unconfirmed` 进入 `pending_reconcile`、`failed_unverified`、`failed_confirmed_zero`、`failed_refunded_zero`、`save_failed_after_charge` 或 `saved`。仅证实未发包可记 `not_submitted`。 |
| `gatewayRequestId, taskId, settlement, chargeSource, recheckCount, nextCheckAt` | 前两项分别来自实际响应的 `x-oneapi-request-id` 和服务端任务号，未知填 `null`，不得拿本地号代填。`settlement` 仅完整核实后记 `{debitQuota, refundQuota, checkedAt}`，未核实为 `null`。扣费来源 `chargeSource` 只在确知时写站点证实的来源枚举，未知写 `null` 并显示「不确定」。复查次数从 0 开始，下一可查时间可空。 |
| `recovery, assets` | `recovery` 取 `disk`、`task`、`memory`、`temp-url` 或 `null`。`assets` 为已核实文件的 `{objectId, rootId, relativePath, bytes, sha256}` 数组，无文件写空数组。只记录相对位置与定位证据。 |

- 实盘暂存用 `<customRoot>/<owner>/stash/v1/<projectId>/<requestId>/<objectId>.<ext>`，主进程分配对象号，按适配器限量并核实实际格式和扩展名。独占写入并核实后才登记 `disk`。补存按对象号幂等，正式件和索引均读回后才可清理已证明归属的暂存副本。中断先核对同一请求目录、对象及索引，不覆盖冲突件。搬家按 §4.3 携带记录和文件，按已验证映射定位，不重复记账。
- 按 05 §7.3 的四路恢复。磁盘件补存，有可续查 `taskId` 只查原任务和下载。内存字节和短期下载 URL 只在主进程按四元键和当前租约保留，提示退出将丢失，重下只允许一次在途 `GET`。遇 403/404/410 清理过期入口。切号、退出或重启后不得靠旧标志恢复内存或 URL。没有可用副本或任务则提示核对原单。所有恢复均禁止生成重发。
- 两份记录都不写会话租约、审批凭证、密钥、提示词、原始响应、临时 URL 或绝对路径。每次恢复重新取得 §1 授权。按旧状态和修订号条件更新，迟到结果不得覆盖新状态。仅本地号、轮询 403、缺少稳定关联或分页证据、未知退款等均不能断言未扣费。完整核验须区分从未正扣与先扣后退，按 05 限次只读复查。记录分片续扫，不按最近 100 笔淘汰，容量不足先拦新单。

### 6.2 防重复登记、事后净额账本与三条无金额防失控状态（按 `#8039116539` 改定）

> **1.0 已取消项（`0.2.x` 不动）**：依据 Alex 拍板与 Nova [`#8039116539`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8039116539)，**1.0 明确去掉**：① 自动任务的单次、单个会话、每小时金额上限及设置里的「最高花费封顶」（取消原 `limits.json` 中的 `taskLimitMicros`、`sessionLimitMicros`、`hourLimitMicros`）；② 所有生成前费用确认卡、预计费用、扣前扣后对比、「本次预留金额」及查不到单价停问（取消 `confirmedByCard`、`estimatedMicros`、`reservedMicros`）；③ 发送前按余额拦截（余额不足改为由站点返回错误，界面写成看得懂的话，旁边能去充值，回来原话还在，由客户点了再发）；④ 飞书/微信遥控审批里「触发扣费」这一项。

每笔生成请求发前登记一份 `userData/budget/v1/<owner>/entries/<projectId>/<前两位>/<requestId>.json`。除 §6.1 公共字段外，必含下列字段；同目录树的运行状态文件保存滚动窗口内自动防失控所需的可信时间戳、`runId` 连续失败计数、本轮起始时间，以及因连着 3 次没做成或一次跑满 1 小时触发的持久化暂停态（不含任何金额上限字段）。金额字段（仅用于事后查账）统一用人民币百万分之一元的非负安全整数。

| 账本字段 | 含义 |
| --- | --- |
| `projectId, requestId, trigger, taskGroupId, runId` | 主进程按可信入口判定 `trigger`。用户手动操作记 `manual`，自动任务 / Bot / 画布工具（`mcp`）/ 遥控（`remote`）归自动入口；忽略画布、MCP 参数自报的来源。`taskGroupId` 与 `runId` 由主进程分配，不授予绕过护栏权限。 |
| `unitCount` | 正整数（至少为 1）。记录本次计入频率窗口的生成次数——例如画布批处理一次生成 8 张按 `unitCount = 8` 计。 |
| `settledMicros` | 事后完整查账核实后的实际净额（人民币百万分之一元）；未核实前固定为 `null`。绝不做发前预估或「本次预留金额」占位。 |
| `billingSource` | 确知来源时按实际结算写入（如余额扣款写 `'API'`、订阅按实际来源标明）；未知时为 `null`，不虚构猜测。 |
| `phase, registeredAt, armedAt` | `registered`（发前登记，**不做金额预留**）、`armed`（可能已发包）、`settled`（已核实实际净额）、`released`（证实未提交后释放）。时间为 UTC 毫秒 ISO，未进入 `armed` 时 `armedAt = null`。 |

1. **发前准入、防重与提交顺序（一条不动）**：
   - 主进程先检查功能开关、参数、输出与暂存目录可写性（**不做发前余额拦截、不做花前确认与估价**）。
   - 按账号串行，在活动根 `.canvas.lock` 下复核根表代次、无搬家事务、四元键去重及下面第 3 条的自动防失控规则；`released` 不计次数，按 `armedAt`（未越 `armed` 取 `registeredAt`）计入 60 秒窗口 `(当前时刻 - 60_000ms, 当前时刻]` 的 `unitCount` 累计。
   - **锁内依次落账 `registered`、写请求 `unconfirmed`、将账本改为 `armed`**，每步核对版本并读回；只有完成本次转换的调用方在复核租约、根与开关后才能发起**唯一一次**生成 `POST`，网络等待前释放锁。任何发前失败均 `POST = 0`；确知未发包才可将已写请求改为 `not_submitted` 并释放为 `released`。拿到网关号 `x-oneapi-request-id` 或 `taskId` 立即记入原单，后续仅续查、补存或查账，断线后不自动重发。
2. **重启、换号与停止约束**：
   - 重启、换号重登或换盘后，先按四元键核对两边最新已提交版本；可证未越 `registered` 或原单已证实 `not_submitted` 才可补记 `released`。已核实结算先写原单，再改账本 `settled`。`armed` 后去向不明的记录保留待核对，不能因为数量满了丢掉最早的，也不能凭时间、缺文件或旧备份释放。切号、换盘和重启**均不重置 60 秒防失控窗口**。因连着 3 次没做成或一次跑满 1 小时而停下的任务，重启以后仍然是停着的，要客户点「继续」才接着跑（绝不自动恢复续跑）。停止马上生效；删文件要客户点头。
3. **三条跟钱无关的防失控护栏（仅管自动任务、Bot、画布工具和遥控；客户自己点的不管）**：
   - 上述 4 类自动入口并发遵守以下三条（点「继续」后该计数/计时重新算，**做完的不重做**；画布工具每次最多 8 张不变）：

| 情况 | 怎么做 | 客户看到什么 |
| --- | --- | --- |
| 60 秒内发到第 13 次生成（`sum(unitCount) >= 13`，一批 8 张算 8 次） | 后面的排队慢慢发（**排队，不拒绝也不弹窗**），按窗口滑出顺次放行 | 「排队中」 |
| 连着 3 次没做成 | 停在这一步，等待人工介入 | 「连着 3 次没做成，先停下了」，写明原因，有「继续」 |
| 一次跑满 1 小时 | 停在这一步，**做完的都留着** | 「已经跑了 1 小时，先停下了」，有「继续」 |

**落地**：`electron/generation-desk.ts` 是扣费生图、生视频的唯一出口，登记、发送、收尾都在 `generate` 一处，请求只能经它的 `send` 回调发出一次。自动运行的状态在 `userData/budget/v1/<owner>/runs/<runId>.json`，60 秒 12 次的计数由 `electron/automations/unattended-rate-limiter.ts` 统一管，自动任务的对话、工具和生成共用一份；重开后第一次登录把最近 60 秒已发的补记进去。登录后第一次用时先收尾上次断电的单子：只到 `registered` 的记为没发、释放；到了 `armed` 的一律待核对，但先看它自己的暂存目录：有写完整、核对得过的作品就登记下来，件数不够仍算待核对；账本有、素材文件夹里没有请求记录的也算待核对。发出去以后磁盘连记录都写不进时，这次登录里以内存里的作品、地址、任务号为准。有生成或取回在跑时不能换文件夹，写搬家日志的那一刻再查一次。不在画布工程里做的作品用 `requests/standalone.json` 里固定的项目号。存进素材文件夹的作品在 `assets/v1/<projectId>/<objectId>.<ext>`。客户自己的 DeepSeek 密钥会话不经过这里。

### 6.3 按站点缓存签名配置和 Windows 助手清单

主进程按 §1 的 `siteId`（`solov` 或 `solov-api`）分目录，以配置种类分别比较时间。仅缓存本站公共配置，无账号、用户输入或凭据。05 中的 `xm`、`api` 映射为对应安装包，不能混作目录键。

| 位置 | 完整已签名外封 `{format, schemaVersion, issuedAt, signature, payload}` |
| --- | --- |
| `userData/cloud-configs/v1/<siteId>/model-capabilities.json` | `format = xingmang-model-capabilities/v1`，上限 512 KiB（Linux 仅消费 `xm` / `solov`）。 |
| `userData/cloud-configs/v1/<siteId>/canvas-templates.json` | `format = xingmang-canvas-templates/v1`，上限 1 MiB（Linux 仅消费 `xm` / `solov`）。 |
| `userData/cloud-configs/v1/<siteId>/cu-agent-manifest.json` | `format = xingmang-cu-agent-manifest/v1`，上限 64 KiB，按 [06 §3.2](06-mcp-and-remote-control.md) **仅用于 Windows 助手**（macOS 用随包助手，Linux 桌面操控关闭仅做内嵌浏览器 CDP，均不下载）。 |

1. 三份文件都原样保存完整外封，`schemaVersion = 1`。冷启动、热加载和替换前按 §3 有界读取，分别按 05 §2 或 06 §3.2 复核格式、站点、UTC 时间、对应域的发布签名和内容。验签通过后才可信任 `issuedAt`。不从单独的时间、摘要或未验签文件恢复时间下限。
2. 同站同种类串行复读比较，仅用验签有效且时间更新的候选原子替换，读回重验后才启用。同戳不同内容一律拒绝。失败时不发布半写文件，站点和三类时间下限互不影响。服务开关缓存另按 08 管理。
3. **模型与模板**按 05 跳过不兼容条目，不裁剪、不重写签名文件。非空载荷须晚于 `bundledAt`。遇旧戳、同戳、无效更新或断网，优先使用本地重验有效且未被随包快照取代的配置。无可用缓存或收到更新且签名有效的 `payload: null` 撤回时回到随包。原样持久化撤回外封，其 `issuedAt` 仍作下限，重启不从旧备份恢复已撤内容。
4. **Windows 助手清单（仅 Windows 端）**没有随包内容，仅随包提供 `minManifestIssuedAt`。macOS 与 Linux 不下载该清单。冷启动缓存缺失或验签失败时，按没有缓存处理，只用随包时间下限。有效时取该下限和已验签 `issuedAt` 中较晚者。早于下限或与有效缓存同戳但载荷摘要不同的清单均拒绝，助手下载次数为 0。只有按 06 验证通过的清单才能用于下载。

## 7. 首发验收

使用隔离的应用数据目录、两站同号与同站异号假账号、本地文件夹及模拟服务。记录文件树、字节摘要、打开与写入次数、根表代次、排队/暂停态和模拟生成请求数。真实卷、卸载重装及系统事件另用隔离的 Windows、macOS 测试机验证；Linux 按独立批次验收，最终测试环境后期再定。

| 编号 | 操作 | 通过条件 |
| --- | --- | --- |
| S1 | 打包态预置原版工作台、`~/.dsh` 样本和外部 CLI 空目录/已有配置，未登录启动再登录，切模式/DeepSeek 来源并重启；Linux 测非 `root`、无 `--no-sandbox` 与无密钥环内存态 | 未登录守护进程数为 0，原版工作台与 `~/.dsh/.credentials.yaml` 读写 0，外部目录新增或改写 0。隔离会话来源（`xm-managed` / `customer-own-deepseek` / `official`）不变，两类 `DSH_HOME` 相互隔离、无 `.env` 且密文存于 `account.dat`（Linux 无密钥环时拒绝明文落盘），未保存草稿可回读，画布 `window.xingmang === undefined`。 |
| S2 | 两站同号共选一根，另加同站异号。挂起副窗口恢复、审批、延时写和资源读取，依次切号、退出、重登 | 各子树互不可见，原锁已释放，偏好随号刷新。A 的旧操作在 B 和新 A 会话执行、展示、提交均为 0，原草稿仅 A 可见。 |
| S3 | 模拟两块内置非 C 盘、仅系统盘，再逐项选择 §3 四类位置、网络盘以及 Linux 符号链接/移动介质/NFS·SMB 挂载。对根、父目录、标记、Harness 目录和文件分别放链接或读中替换目标 | 推荐可用空间最大者，四类提示与阻断逐项命中。软链、联接、重解析点、多硬链、Linux 网络/只读挂载、越界或重叠全部拒绝，外部哨兵内容不变。 |
| S4 | 根甲→乙→丙跨盘迁移，分别在复制中、校验后、根表替换后断电再重试。另注入磁盘满、哈希不符、锁冲突、并发切号及付费前请求记录写失败 | 切换前仅旧根有效，切换后仅新根可写。两次迁移完成后逐件摘要相同、无重复和半文件，栈为乙、甲，其他账号 0 改写。试写成功但请求记录写失败时生成 `POST = 0`。 |
| S5 | 换盘符、旧盘离线、重装后重选根，分别加入伪同名文件、重复根标识、已删除对象。再用搬家前的交付记录查原件 | 有效根找回全部作品且可定位原交付文件。错误盘 0 写入、旧根 0 写入，冲突不自动认领，已删对象不复活。 |
| S6 | 将旧库设只读，预置损坏任务、已清空聊天、缺关联项目的视频，连续预览两次，再分别取消和确认一次导出，最后勾清登录卸载（含 Linux 非默认自定义配置目录） | 原件哈希、`lastOpenedAt`、旧项目数、空聊天和损坏占位不变，`.corrupt-*.bak` 新增 0；非默认配置目录演练未在默认目录另建。仅确认产生一份新副本，重装后仍在。 |
| S7 | 三个系统入口及 Linux `.xingcanvas`（`application/x-xingcanvas`）冷启动与 `second-instance` 分别投递两份不同文件。未登录先拒绝再重投确认。首份读取挂起时分别执行 A→B、A→B→A 和退出重登 | 确认前读取 0，失效后第一份不展示，第二份读取、展示及写库均为 0。不切号的对照组按序预览两份，自动创建项目 0。 |
| S8 | 联动 08，预置三类在途数据，模拟 `0.2.27` 直升、成片落盘后回执前中断，回退改造版 `0.2.28`，再完成 101 单后重试首单 | 旧库 0 改写，其他账号不可见，每笔最多交付一次，新增生成 `POST = 0`。 |
| S9 | 用 1.0 写出的实盘样本交给经典版读取，再反向读取经典版补齐的回执。甲→乙→丙→甲，分别注入多余字段、对象备份、删除标志和搬家日志 | 两端认可同一件，乙、丙的 `source` 指甲，迁回甲为 `null`。异常不认领、不覆盖、不复活，日志在场不发布。 |
| S10 | 两进程分别争抢三种锁，强杀持锁进程。搬家前还要分别模拟有旧尝试但无临时件、仅有合法临时件和旧尝试锁占用。分别停在仅余暂存 JSON、`pending` 临时件、`prepared`、正式件与索引之间、索引与回执之间 | 忙时不抢，退出后原空锁可复用。孤立暂存不证明未提交。按 §4.2 继续同一交付。只有旧尝试已解锁、清空并核实或已完成交付才能切根，已有正式件不再下载，多链接和异常锁旁文件阻断。 |
| S11 | 依次在 `registered`、`unconfirmed`、`armed` 和结算落账之间断电或写失败，再切号、搬家、重启。预放 105 笔待核对，取消下一单并回退再升级 | 发前失败生成 `POST = 0`，不明状态不重发。未结不丢、已结不重算，首单仍可核对。不同站、不同账号及同请求号不同项目互不覆盖。 |
| S12 | 同一自动任务跨窗口拆单，模拟 MCP 自称手动、站点返余额不足错误、无花前确认卡/无花费上限及事后查账；另测 `customer-own-deepseek` 会话 | 来源按主进程通道认定。发前不弹费用确认卡、不预估费用、不按余额拦停（余额不足译为白话 + 充值入口 + 原话保留由客户点了再发，绝不自动重发）。事后按实际净额落账，来源照实写 `API` 或不明时写「不确定」，仅完整证据区分零扣费与已退款。自备 DeepSeek 密钥会话生成星芒扣费记录 `= 0`。 |
| S12a | 测三条无金额防失控护栏与停止约束：① 自动入口 60 秒内发起第 13 次生成（含一批 8 张按 8 次计）；② 连着 3 次没做成并重启应用；③ 一次跑满 1 小时并重启应用；④ 点「继续」及重启/切号复核；⑤ 客户手动连点超过 60 秒 12 次 | ① 自动超 12 次改为排队慢慢发并显示「排队中」（不拒绝不弹窗），重启/切号不重置 60 秒窗口；② 连败 3 次停步显「连着 3 次没做成，先停下了」+ 原因 +「继续」，重启后仍保持停着不自动续跑，须点「继续」才重算接着跑；③ 满 1 小时停步保留已完成并显「已经跑了 1 小时，先停下了」+「继续」，重启后仍保持停着不自动续跑，须点「继续」才重算接着跑；④ 点「继续」重算且做完的不重做；⑤ 手动连点不排队、不弹窗、不拦停；停止马上生效，删文件需客户确认。 |
| S13 | 分别仅留实盘件、原任务号、内存、临时链接或无副本。双击重下、链接过期、持久化任务号后轮询 403、切号再重登 | 每笔含原始提交的生成 `POST = 1`。双击只有一次在途下载，内存和链接不跨租约，过期入口清除，403 不改为未提交。记录、备份和诊断无明文凭据、提示词、临时 URL。 |
| S14 | 两站的模型表和模板表（及 Linux 仅 `xm` 站）分别注入乱序、同戳、超限、篡改、断网和写入中断，再下发有效新撤回、重启、重放撤回前旧表 | 有效缓存优先，不互相覆盖。无有效缓存或有效新撤回才用随包，撤回时间下限重启后仍生效，更新且有效的表可重新启用。 |
| S14a | 两站分别冷启动，篡改本地 Windows 助手清单的签名，再送早于随包下限的清单；另用有效缓存测试旧戳、同戳不同摘要和超过 64 KiB（并核 Linux/Mac 0 下载该清单） | 坏缓存不提供时间下限，按 `minManifestIssuedAt` 拒绝旧清单。有效缓存的时间下限不能倒退。所有无效候选均不下载助手，Mac/Linux 下载次数 `= 0`，不影响另一站、模型表或模板表。 |
