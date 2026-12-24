# M0-08 升级与无损回退操作规程

依据 [冻结规格 §2.1–2.4、§8.1 第 8 项、§8.2–8.4](https://github.com/xufei5620/xingmang-ai-manager/blob/99b53f10983975ffb56edfb83d27aa95dd511b39/docs/XINGMANG-AI-1.0-SPEC.md) 和 [任务板 #2562](https://github.com/xufei5620/xingmang-ai-manager/issues/2562)。除第 1 节另列的经典版找回实现外，现状以 `v0.2.27`（`fd8259e0`）与 `v1-orca`（`79806382`）为准。放行条件仍需逐项验收，本文件不授权发布或回退。

按 [Alex 2026-12-24 的发版决定](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007989290)，**Windows、macOS 先发，Linux 验收通过后单独发当时最新的 1.0 版本**，无需补齐首批同号版本。代码和 CI 继续覆盖三平台。Linux 其余要求见 [12 月 23 日补充要求](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7983863116)。核对基线为 [主线 `523e39a3`](https://github.com/xufei5620/xingmang-ai-manager/tree/523e39a3daa6ec88275ad09c4ff5101db10d947e) 与 [M0-13 `d1e523b0`](https://github.com/xufei5620/xingmang-ai-manager/pull/2615/commits/d1e523b0835fb3703bb1b36254d40f37e2ff34f4)。

**先冻结第 1 节，两个分支共用一套样本。** `v1-orca` 的 1.0 写入端须兼容 [#2571 经典版实现（`64ec7360`）](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/docs/ROLLBACK-0.2.28.md)。允许从 `0.2.27` 离线直升本批的 1.0 成品。下文的 `1.0.0` 是示例，演练和审批均代入本批实际版本。唯一正式回退目标为 **`0.2.28`**，须先通过验收，未改造的 `0.2.27` 看不懂新回执。

## 1. 跨版本契约 v1

### 1.1 归属与目录

主进程按 [04《存储与 I8 契约》](04-storage-and-i8-contract.md) 核对当前包、登录账号和请求窗口。持久化键为 `(siteId, userId)`，`userId` 是无前导零的正安全整数十进制字符串。`xm` 包取 `solov`、`xm-account`，`api` 包取 `solov-api`、`api-account`。下表中 `<owner>` 展开为 `<realmId>/user-<userId>`。同号跨站不共用记录。

| 位置 | 规则 |
| --- | --- |
| 旧根 `<old>` | [旧版分站根](../../electron/realm-data-roots.ts) 分别为 `userData/` 和 `userData/realms/api-account/`。只读访问当前账号，禁止遍历其他账号补配。 |
| `<old>/ai-unsaved-images/user-<userId>/` | 只收文件名为 64 位小写 SHA-256 加 `.png`、`.jpg` 或 `.webp` 的实盘暂存图。校验摘要及真实格式。仅留内存的图不能跨进程保证找回。 |
| `<old>/{canvas-video-tasks,chat-video-tasks}/user-<userId>/video-tasks.json` | 两份独立源，分别覆盖旧画布和聊天共用的剪辑任务。兼容旧格式及版本 2，区分 `tasks`、`finished`、`unconfirmed`。不调用会修库的读取函数。 |
| `userData/recovery-inbox/v1/<owner>/` | 下称收件箱。`state.json` 保存接管状态，`records/<前两位>/<deliveryId>.json` 每笔一份。收件箱和尝试锁均不随媒体搬家。 |
| `userData/media-roots/v1/<owner>/` | `roots.json` 与 `<customRoot>/.xingmang-media-root.json` 联合定位。搬家期间保留 `transaction.json`，经典版见到它就暂停媒体根解析与发布。 |
| `<customRoot>/<owner>/` | 下称账号子根。`manifest.json` 只存清单头，预建同卷 `objects/v1/`。`objects/v1/<前两位>/<deliveryId>.json` 每件一份，和回执一样取 `deliveryId` 前两个字符分片。 |
| `<customRoot>/<owner>/recovered/v1/<deliveryId>/` | 正式文件 `asset.<ext>`，同目录独占临时文件 `<attemptId>.part`。`relativePath` 从账号子根起算，固定为 `recovered/v1/<deliveryId>/asset.<ext>`。只使用主进程生成的名字。 |

**执行授权**在入队时绑定 `(siteId, userId, sessionRevision)`。出队、每次异步返回、发布文件、提交清单、写回执和回传窗口前再次核对，切号与提交串行。A→B→A 也作废，重登从持久记录重新授权。会话版本、凭据、原始回复、提示词、临时 URL 和绝对路径均不进交付记录。

### 1.2 可互读的字段

两版的状态、回执、根表、根标记、清单头和对象条目均为 UTF-8 JSON 对象，每份最多 64 KiB。只写所列字段，拒绝重复键、未知版本、额外字段、类型强转和舍入成整数的小数。`version` 固定为数字 `1`，`generation` 为正安全整数。状态和回执的 `revision` 从 1 逐次加 1，限安全整数。`updatedAt` 用 UTC 毫秒格式 `YYYY-MM-DDTHH:mm:ss.sssZ`，时间戳不决定胜负。`deliveryId`、`rootId`、`attemptId` 为规范小写 UUID v4，`sha256` 为 64 位小写十六进制。

- `state.json` 字段为 `version, siteId, userId, revision, updatedAt, phase`，`phase` 只取 `scanning` 或 `active`。1.0 首次接管先建空 `records/`，在任何旧任务调度前持久化 `scanning`，完整盘点、登记并复查后才转 `active`。两版中断后继续盘点，不重建已登记的交付。`active` 仍要复核来源和记录，禁止据此推断某笔未收费。
- 每份交付记录必含下表全部顶层字段。可空字段必须显式写 `null`。修改格式须先让回退包读懂并重演升级回退，不能单方改写 v1。

| 字段 | 类型与约束 |
| --- | --- |
| `version, revision, updatedAt, siteId, userId, deliveryId` | 按上文。归属、目录、分片、文件名与内容必须一致。首次登记时分配一次 `deliveryId`，此后不可重新分配。 |
| `source` | 枚举 `stashed-image`、`canvas-video`、`chat-video`。 |
| `taskId, requestId, projectId, imageSha256` | 字符串或 `null`。视频任务号匹配 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`，项目号匹配 `^[a-f0-9-]{36}$`。聊天视频的项目号为 `null`。请求号长度 1–160 个 UTF-16 码元，按 [v1 解析器](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/electron/recovery-inbox-v1.ts) 排除控制字符、`://`、绝对路径及独立词 `apiKey`、`accessToken`、`refreshToken`（忽略大小写）。视频无任务号时必须有请求号，限 `pending`、`reason` 非空、`attempt=null`。视频的 `imageSha256` 为 `null`。暂存图只填 `imageSha256`，其余三个为 `null`。 |
| `phase, reason` | `phase` 取 `pending`、`prepared`、`delivered`。`reason` 通常为 `null`，证据不足时可取 `unconfirmed`、`conflict`、`unavailable` 或 `invalid`，保留最后可证阶段及定位信息。 |
| `attempt` | 仅在已登记的取件尝试中填写 `{attemptId, rootId, generation}`，其余为 `null`。主进程生成 `attemptId`，绑定当时的活动根及代次。`prepared` 必填且根与 `asset.rootId` 一致，`delivered` 置空。 |
| `asset` | `pending` 为 `null`。新件使用 `{origin:"media", rootId, relativePath, bytes, sha256}`。暂存图的 `sha256` 必须等于 `imageSha256`。旧 `finished` 已能定位的视频仅在 `delivered` 使用 `{origin:"legacy", assetId, bytes, sha256}`，按同站同号原 `source` 验证旧库归属及 43 位 `[A-Za-z0-9_-]` 编号，禁止写回。两类 `bytes` 均为正安全整数，图不超过 64 MiB，视频不超过 512 MiB 且遵守更小的来源上限。`ext` 仅取上述图片扩展名或 `mp4`，须与实际内容相符。 |

**唯一性**　视频按同一归属下的 `taskId` 查重，保留来源和项目作一致性校验。相同任务出现在两处、同一请求映射多任务或项目归属冲突时，先暂停核对，不发第二份。`requestId` 只是回查别名，按归属、来源和原项目消歧，不能凭请求号、时间或金额猜测任务。无任务号的旧请求按归属、来源、项目和请求号登记一次，补齐唯一可信关联前不自动生成。暂存图按归属与内容摘要去重，不能据此合并计费记录。

**容量**　交付与待核对记录均无条数淘汰。分片有界读取、可续扫，派生索引可重建。索引缺页、扫描未完、超出单次预算、异常文件或无权限都返回「待核对」。一次检索未命中不构成未提交证明。[旧任务表](../../electron/ai-video-task-store.ts) 最多保留 200 个任务、各 100 条完成和未确认记录，不能承担跨版本去重。

**媒体根与对象条目**　按[经典版根表及清单校验](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/electron/recovery-media-root.ts) 写入。仅 `origin="media"` 的交付使用下列对象条目。

| 文件 | 完整字段 | 写入与核对 |
| --- | --- | --- |
| `roots.json` | `version, siteId, userId, generation, activeRootId, fallbackRootIds, locations` | 只准一个活动根。`fallbackRootIds` 按新到旧只读，去重且不含活动根。首次代次为 1 且列表为空，之后列表非空，代次大于列表长度。`locations` 为每个根各存一份 `{rootId, volumeId, pathHint}`，不多不少。 |
| `.xingmang-media-root.json` | `version, rootId` | 标记与所在卷、登记位置和清单头一起核对，不凭盘符认领。 |
| `manifest.json` | `version, siteId, userId, rootId, generation, predecessorRootIds` | 归属与所在根一致。前序根为已登记的 UUID 数组，去重、不含自身，长度小于该根代次。活动根的代次与根表相同，前序数组与 `fallbackRootIds` 逐项同序相等。只读旧根代次须更小。 |
| `objects/v1/<前两位>/<deliveryId>.json` | `version, siteId, userId, rootId, generation, objectId, revision, relativePath, bytes, sha256, deleted, source` | 归属、根、代次与所在清单头一致。`objectId=deliveryId`。可找回条目固定 `revision=1`、`deleted=false`，路径、长度、摘要逐项等于回执的 `asset`。所在根为原交付根时 `source=null`，否则 `source` 填原 `asset` 的 `{rootId, relativePath}`，原根须在该根前序列表中。连续搬家也保留最初来源，不改回执。 |

`volumeId` 取 `String(fs.lstatSync(customRoot, { bigint: true }).dev)`，为无前导零的十进制字符串，最多 20 位，允许 `0`。`pathHint` 用 `/` 分隔卷内相对路径，最多 4096 字符，每段 1–255 字符。拒绝点段、反斜杠、盘符、控制字符、Windows 非法字符或设备名、尾点尾空格及 `xm-account`、`api-account` 段。按 04 复核本地内置卷、路径边界与根间重叠，断盘不换写根。

### 1.3 中断恢复与交付次序

**取锁。** 两版统一按 [04 §4.2 收件箱、锁与原子交接](04-storage-and-i8-contract.md#42-收件箱锁与原子交接) 使用 SQLite 排他事务。活动根 `.canvas.lock`、收件箱 `.inbox.lock` 和单次取件 `attempts/<attemptId>.lock` 的路径、文件校验与事务步骤均以该节为准。遇忙即释放本轮已取的账号锁，按下文重试，其他错误停下待核对。

**正常交付**　按[账号盘点](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/electron/recovery-account.ts)与[取件流程](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/electron/recovery-delivery.ts)执行。

1. **先拦截再调度。** 两版启动先检查接管状态与 v1 记录，再注册旧队列。`0.2.28` 在未经过 1.0 的机器上仍支持经典版正常使用。仅在确认无接管痕迹时走原队列。收件箱已存在即视为接管。若本进程曾见收件箱或已存在本账号根表目录，收件箱缺失也不得回到原队列。状态缺损、只有部分记录或旧请求去向不明一律待核对。明确新建的作品与旧任务恢复分流，不能把旧重试转成新建。
2. **登记意图。** 在收件箱锁下复查来源并查重。旧库已有可证成品直接写 `delivered` 只读定位回执，其余先持久化 `pending` 再取件。`reason` 非空时保留证据并停下待核对。`tasks` 仍有任务不能证明没落片。升级前疑似已落片却缺少 `finished` 且无可靠关联时先待核对。经典版续做 `scanning` 时，对没有可靠成品证据的未登记视频标 `unavailable`，关联矛盾标 `conflict`，无任务号的未确认请求标 `unconfirmed`。暂存图只复制，视频只续查原任务和下载已生成的成片。所有远端读取沿用 I10 校验。无任务号、403、超时或取消均不进入生成入口。
3. **登记尝试。** 取活动根锁、收件箱锁，复核 `active`、授权、根表和回执。确认没有对象条目或异常遗留件，持久化 `pending` 的 `attempt` 后取得该尝试锁。释放收件箱锁和活动根锁，仅持尝试锁取件。视频独占创建 `<attemptId>.part` 并逐块限量写入、刷盘，图片先读取原图。网络等待不占账号锁。
4. **准备与发布。** 持尝试锁按原顺序重取两锁，复核授权、活动根及代次、`active`、回执版本与完整内容，确认对象条目仍不存在。图片此时独占写入临时件并刷盘。两类文件均复核实际格式、字节数及摘要，先写 `prepared` 和完整 `asset`，再同目录独占发布正式件。重验正式件，按 `objectId=deliveryId` 仅补缺失的对象条目，已存在须完全一致。确认可按索引定位后，最后写 `delivered` 并清空 `attempt`。依次释放收件箱锁、活动根锁、尝试锁。每步独立提交，两处存储之间无全局原子性。

**每次提交**　按 [I8/I9 文件操作](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/electron/recovery-files.ts) 逐级拒绝符号链接、重解析点和越界，只接收单链接普通文件。限制读取大小，打开后 `fstat`，读写前后复核文件与父目录身份、权限和授权。

- JSON 独占写同目录 `.<目标文件名>.<小写 UUID v4>.tmp`，刷盘并读回核对。更新状态或回执时，比对预期修订和主件原始字节，先将当前原件备份到 `.<目标文件名>.bak`，再原子替换主件并读回。只轮换同一记录的上一修订，来源、项目和既有任务号、请求号、图片摘要不得改变。主件或备份在提交前被替换就停。中断留下与主件字节相同的备份可复用。收件箱分片中合规的暂存件只核对文件名、分片、单链接及大小，不解析、不当作主件、不删除。缺主件时备份不代替主件，仅有暂存件也不能据此新建或重提。
- 首次写入 JSON 和发布成品都先刷盘，同目录用 `link` 独占创建目标，核实两个文件名指向同一文件且恰有两个链接，随即 `unlink` 临时名并复核只剩一个链接。POSIX 在两次目录项变更后分别刷目录。禁止覆盖式改名或直接复制到正式名。中断遗留双链接时保留现场待核对。

**恢复时先看本地。** `0.2.28` 须能在原活动根补完事务，不导入或写回旧库。补交前按锁序核对回执、原活动根与代次、尝试锁及 I8。补交时证据不足、交付目录有额外项或内容不符一律待核对。已交付件只读复核，不要求重新枚举交付目录。

| 回执 | 可继续的操作 |
| --- | --- |
| `pending` | 有旧尝试先核对当前根与代次并取得旧尝试锁。目录不存在或为空时无需清理，可登记新尝试。只可清理该目录内唯一、归属可证的同名旧 `.part`，包括零字节件。不得直接发布。遇正式件或对象条目就停。重试沿用原任务和 `deliveryId`，换新尝试号，持新尝试锁后释放旧锁。 |
| `prepared` | 取得原尝试锁。若仅有匹配的临时件且尚无对象条目，继续原提交。若仅有匹配的正式件，只补缺失的对象条目和回执，不重新取件。两者都没有则停。 |
| `delivered` | 按 `origin` 只读定位，不下载、不生成。媒体先验活动条目，仅当条目有效而文件缺失，才按根表顺序只读查同一版本，复核旧根清单与条目。无论从哪一根读取，都核对实物格式、字节数和摘要，返回前再验活动条目与回执。 |

对象条目旁存在 `.<deliveryId>.json.bak`，或条目已删除、修订未知、字段不符，均须停下待核对，禁止原地修复或用旧件复活。搬家时暂停发布，按 [04 §4.3](04-storage-and-i8-contract.md#43-搬家提交与恢复) 的锁序核对旧根与代次，非阻塞取得原尝试锁。`pending` 有旧尝试时须查明无正式件和对象条目，目录为空或不存在时无需删件，有临时件仅收回该尝试唯一合法的 `.part`。在锁内以新修订持久化 `attempt = null` 并读回核实，切根完成后再按新根代次续取。`prepared` 即使只有匹配临时件，也须在原根补交至 `delivered`。有占用、遗留不明或无法完成时均阻止切根。

**所有入口复用相同判定。** 覆盖 [登录、轮询、停止后收尾与手动续查](../../electron/ai-video-service.ts)（含 `resumeUser`、`resumeVideoTask`、`resumeRequest`、`finishAfterStop`）、`useVideoStudio`、`useChatController` 和 [图片补存](../../electron/ai-unsaved-image-stash.ts) 的登录及 1/5/15/30 分钟定时器。旧记录命中只返回已定位、续查中或待核对，禁止返回会触发重提的 `null`。对已接管来源禁用旧 `finish`、自动删暂存图及全账号扫描。双击、双窗口、重启、索引重建都只能发布同一个 `deliveryId`。

**验收主线**　预置同号双站、实盘暂存图、画布与剪辑各一笔、旧项目缺失及未回任务号样本。`0.2.27 → 1.0.0` 直升，在正式件落盘后、清单或回执提交前分别断电，再覆盖回 `0.2.28`。另完成 101 单后重试首单，同时触发登录、轮询、双击。用隔离样本统计旧任务新增生成 `POST = 0`、每笔逻辑成品最多一份、旧库字节及目录项零变化。另测 100 笔待核对后再取消新单、磁盘满、损坏索引、丢盘、切号与重新升级。明确显示待核对并保留记录才通过异常用例。

**互读与锁验收**　用同一份隔离目录，让 1.0 写、经典版读并补交、再由 1.0 重开。分别在 `scanning`、`pending` 遗留空临时件、`prepared` 仅有临时件、正式件发布后、对象条目写入后中断。验证匹配的 `prepared` 无需重新下载，最终条目和回执均只有一份。另测连续搬家、旧根可读但活动条目缺失或已删、错代次、孤立 `.tmp`、对象 `.bak` 和双链接，异常不得重提或复活。

用隔离样本逐把锁做双进程争用。让两版同时恢复同一笔，记录加锁顺序与取件次数，再中断持有尝试锁的进程，让另一进程重试。按以下三项验收。

1. 同时需要两把账号锁时，先取 `.canvas.lock` 再取 `.inbox.lock`，未获锁时立即返回并释放本轮已取的账号锁。
2. 持有者正常取件时，另一进程不得重复取这笔。网络等待期间，其他任务仍可取得两把账号锁。另在下载最后一块到达时让另一进程短暂持有账号锁。取件者应保留尝试锁，在账号队列外短暂退避，重新核对授权再按原序取锁。此时只下载一次。仅在尚未进入写入步骤时有界重试，持续占用、取消或切号均须交还锁并保留回执。
3. 强制结束持有者后，另一进程无需删锁即可重锁，按回执状态继续。允许续取中断的下载，禁止重发生成请求。两轮分别核对每笔最多交付一次、新增生成 `POST = 0`。

注入只读、非空、旁文件及链接，均须拒绝且不改原件。参照[离线互读样本](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/electron/recovery-inbox.test.ts)与[锁测试](https://github.com/xufei5620/xingmang-ai-manager/blob/64ec7360bbf99f03fe9d1df777474d899b9c4098/electron/recovery-lock.test.ts)，正式包和真实断电另行记录。

## 2. 出包前逐项核验

### 2.1 身份和双站

- [ ] 保持 `package.json.name = xingmang-ai-manager`、`appId` / AUMID / `windowsAppUserModelId = com.xingmang.ai.manager`、Windows 和 macOS 的 `productName = 星芒AI管理工具`（Linux 见第 2.5 节） 及原可执行文件名。核对 [打包配置](../../electron-builder.config.cjs)、`login-launch.ts`、安装目录、开始菜单、通知、任务栏、登录启动及卸载项。工作台 `dev-instance-identity.ts` 正式常量 `BASE_APP_NAME` 改为「星芒 AI」，`BASE_APP_USER_MODEL_ID` 使用上述 AUMID。拒绝残留 `com.stablyai.orca`、`cc.solov.xingmang.workbench`。
- [ ] 沿用 `%APPDATA%\xingmang-ai-manager`、原系统加密身份和 Mac 钥匙串条目 `xingmang-ai-manager Safe Storage`。工作台数据仅进 `userData/orca/<owner>/`，不得触及独立安装的原版或 `~/.orca`。升级、降级和卸载均不删除旧 `canvas-projects/`、`XingmangAI/`、`星芒画布/`、`chat-history/` 或跨版本收件箱。
- [ ] Windows 和 macOS 双站逐项核对，Linux 仅验 `xm`。检查 `resolvePackageSite()` 的非法值拒绝、`extraMetadata.xingmangPackageSite`（历史站写 `api`，星芒站按现有约定省略）、各自的 `generic` 更新源、分站签名、账号域锁定及双门禁。移除上游 GitHub Release 更新源。实际解包检查**服务选站、欢迎页客服、反馈二维码、更新源**，分站跑 [verify-package-site](../../scripts/verify-package-site.cjs)。Windows、macOS 在 `api` 侧另跑 `publish-guard.cjs --other-site`，隔离副本对调两站服务 JS 必须被拒。Linux 按 `xm` 单站验，拒绝 `api` 包，不造另一站清单。

### 2.2 Windows 原地覆盖

1. [NSIS](../../build/installer.nsh) 固定 `oneClick=false`、`perMachine=true`、`allowToChangeInstallationDirectory=true`。核对 HKLM 和原安装目录，标准用户凭另一管理员批准升级也不在其个人目录装第二份。默认路径、自选含空格路径和非系统盘各演一次。安装锁放 `ProgramData` 并保护 SDDL，禁用提权后 `SetShellVarContext current` 推断原用户及上游拒绝空格路径和 `windows-bridge-onehop` 逻辑。
2. 保留 `XINGMANG_INSTALL_DIRECTORY_SDDL` 和 `afterPack` 生成的 `XINGMANG_PACKAGE_ENTRIES`。升级卸载只处理 `Format=2` 清单中可证归属的内容，清单缺损就停。保留用户文件，禁止递归清空安装目录或外部守护目录。两个来源的钩子仍有按映像名强杀的旧路径，合并时安装与卸载都要替换。按规范化 `$INSTDIR` 的完整目录边界、预期程序清单、PID 和进程身份确认仅关闭本包主进程及托管守护。同名异目录、相似前缀与独立原版保持运行。
3. [更新清单签名](../../scripts/update-manifest-signature.cjs) 对 `latest.yml` 每个 `files[]` 项使用 Ed25519 双签。`xingmangSignature`（v1）覆盖版本、原始文件 URL、SHA-512，`xingmangSiteSignature`（v2）另绑定 `xm` 或 `api`。发布时两者逐项验，`0.2.27` 起客户端只采信本站 v2，严禁退回仅验 v1。任一漏签、错站、换包、摘要或地址变化都阻断发布。`0.2.28` 回退档案预先双签，事故中不临时补签。
4. 无 Authenticode 阶段保留 [提权交接](../../electron/windows-update-handoff.ts) 与 [verified-install.ps1](../../build/update-handoff/verified-install.ps1)，从下载校验到最终执行复核同一安装包和目标目录。拒绝提权、文件被换、校验不符时原版仍可启动。按 03 验最终包和子进程环境，两项 fuse 豁免未签不能放行。

### 2.3 macOS 的两道系统门槛

**先测再填。** 当前设计的主包 `LSMinimumSystemVersion` 为 13.4，随包 Node 和终端助手为 13.5。逐架构检查主包与助手各自 `Info.plist`、`otool` 的 `minos` 和运行路径。助手下限不能代替主包下限，不能为了放行而降低助手下限。

1. 用装有 13.3、13.4、13.5 的 arm64 与 x64 真机登记产品版本和 `os.release()`。按最终主包下限锁定三段式 **Darwin 内核版本**，要求能分开两侧实测机器。无法分开则暂停。`electron-updater` 6.8.9 用 `semver.lt(os.release(), minimumSystemVersion)` 比较。`13.4` 可能解析失败后放行，`13.4.0` 与 Darwin 22 比较也会误放行。模拟 `22.5.0` 阈值时拦 `22.4.0`、放 `22.5.0`，仅为测试样本。
2. `app-builder-lib` 26.15.3 不自动写此值。两站各自向两份待合并的 `latest-mac.yml` 显式注入 `minimumSystemVersion`，[合并脚本](../../scripts/merge-macos-free-artifacts.cjs) 当前继承第一份元数据，须改成合并前断言两架构均存在、格式正确且与批准阈值相同，合并后再验两站最终清单。回退档案使用 `0.2.28` 自己的兼容下限，不能继承 1.0 的门槛。
3. **客户端先验分站签名，再交给 Squirrel。** 按[主控裁定](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7938201792)，1.0 的 `shouldVerifyUpdateSignature('darwin')` 必须返回 `true`。按本机架构选定 `files[]` 项，核对下载包的 SHA-512，只采信本站的 Ed25519 `xingmangSiteSignature`（v2）。缺签、验签失败或摘要不符立即拒装，不回退到 v1，不交给 Squirrel.Mac。通过后仍须由 Squirrel.Mac 按已装应用的指定要求验签，两层都通过才可安装。`0.2.27`、`0.2.28` Mac 客户端只做原生验签，属于旧版可验范围，不计入 1.0 验收。
4. **两站分别合并、双签和验签。** `publish-release.yml` 在受控发布环境中，对 `xm`、`api` 各自合并的双架构 `latest-mac.yml` 候选清单调用扩展后的 `scripts/update-manifest-signature.cjs`，依次执行 `sign` 和 `verify`。按第 2.2 节逐项签发并验证 `xingmangSignature`（v1）与本站 `xingmangSiteSignature`（v2）。`scripts/merge-macos-free-artifacts.cjs` 在合并结果交付前断言 arm64、x64 各有对应文件且每项双签齐全，缺架构或缺任一签名均拒绝合并。未通过双签验证不得归档、发布或切换根清单。`0.2.28` 的 Mac 回退清单也须预先双签、验签并冻结，事故时不补签。
5. `minimumSystemVersion` 只用于在线自动及手动检查，仍不纳入 Ed25519 签名载荷，按第 2 条单独核验。离线独立 DMG 不经清单，启动由 LaunchServices 按主包 `LSMinimumSystemVersion` 执行。

| 真机分组 | 必须留下的证据 |
| --- | --- |
| 13.0–13.3 在线 | `0.2.28` 按最终产品下限拒绝下载并中文说明留用方式。另测错过轻推的原装 `0.2.27`，带齐 58 条随包说明且首页已有专属提示。两版自动、手动检查均不下载不兼容包，旧应用正常启动。下载页、镜像和客服均可获知原因与留用入口。兼容机不得收到不支持误报。 |
| 13.0–13.3 离线 | 预先复制独立 DMG，检查下载页、镜像、包元信息上的系统要求和经典版说明。验证误覆盖后的启动限制及用同站 `0.2.28` 无损恢复。不能用「未下载」替代。 |
| 13.4 | 验证 `macos-daemon-launchd` 的 `os-too-old` 正常走桌面派生守护，冷启动、重启和会话恢复均可用。 |
| 13.5+ | 验随包 Node 和终端助手全功能。有旧 launchd 守护时分别模拟 `exited-before-ready` 和 `bootstrap-refused`。拒绝另起降级实例，旧守护继续服务、旧会话可恢复，同一端点只有一个实例。 |

**13.4 失败立即停放量。** 修通并重验，或由负责人正式批准升到 13.5。后者必须同步改主包 `LSMinimumSystemVersion`、两站 Darwin 阈值、`0.2.28` 判断与中文提示、官网下载页、镜像和客服说明、验收分组。重建受影响的正式包与档案，按新批次重验 13.4 拦截及离线回退、13.5 放行和交接。任一项未同步不得继续。

**旧版告知限制。** [0.2.27 更新器](https://github.com/xufei5620/xingmang-ai-manager/blob/fd8259e075c72227638b0ae8c437b20a77f19442/electron/updater.ts#L1806-L1809) 一般检查收到 `update-not-available` 会置空 `availableVersion`，复查已下载包另有分支。版本卡可能显示「已经是最新版本」，随包说明优先。`knownIssues` 只能按应用版本和平台筛选，不能精确指向低版本系统，首页也可能让位。不得以远端文案代替上述双路径。

**权限与签名。** 主包、嵌套应用和原生助手分别设权限白名单，移除无关敏感权限和启动期蓝牙触发，恢复实际所用的中文用途说明（含麦克风）。三个嵌套应用、五个辅助二进制及 `koffi`、`transcribe-cpp` 依赖库按依赖由内向外签名，清除旧 Team ID 与子包身份，核对 `verify-macos-free-artifacts.cjs`。启动零权限弹窗，用户主动触发才先说明再请求。沿用现役自签身份，给出辅助功能和录屏重授权指引。钥匙串拒权必须保留凭据库。未来换 Developer ID 先用旧证书发引导版，再手动覆盖一次公证 DMG。顺序为应用签名公证 → ULFO/ULMO 压缩 → DMG 签名 → `notarytool` → `stapler staple`，之后不得重压。

### 2.4 残余代理与历史保险箱

- 移除 Mihomo 内核及加速 worker，主进程延迟调用 [残留探测](../../electron/acceleration-development-host.ts) 的等价实现。最多两次 `lstat` 检查 `userData/acceleration-development/proxy-lease.json` 和同名追加 `.lock`，只有两者均为 `ENOENT` 才跳过。命中、拒权或异常须走安全核对，禁止跟随链接。
- 规格中的 `restoreSystemProxyFromLease()` 指恢复行为。Windows 保留 [restorePending](../../electron/platform/windows-system-proxy.ts) 的日志、租约、属主存活检查。以完整 `applied` 快照比较并交换（CAS）到 `before`，仅绕过列表被用户修改时合并保留，再以刚读快照做第二次完整 CAS。已改用别的代理不覆盖，恢复失败或归属不明保留记录待核对。Mac 按 [restoreQuietly](../../electron/acceleration-development-worker.ts) 的安静路径提取恢复逻辑，保留原生锁和权限边界，不为恢复唤起旧 worker 或启动弹窗。保留 `stale-proxy-environment.ts` 清除子进程失效环境变量。演练无残留、活租约、仅锁、正常恢复、用户换代理、仅改绕过项、二次竞争和拒权。
- 旧项目、旧聊天及损坏记录用 04 独立只读预览器。禁用会改 `lastOpenedAt`、移走损坏文件、清空索引或自动导入的旧接口。连续预览两次，原件摘要、项目计数、清空状态、损坏占位和目录均不变。仅经显式确认导出到新位置。冷启动、`second-instance`、`open-file` 从第一层入队即绑定三元租约，挂起第一件后切号，剩余文件零读、零展示、零写入。未登录收到文件须登录后再明确确认。

### 2.5 Linux 双架构覆盖和降级

[0.2.27 正式发布记录](https://github.com/xufei5620/xingmang-ai-manager/releases/tag/v0.2.27) 已有两份 deb。Linux 只出星芒站（`xm`），沿用[包名与架构映射](../../scripts/linux-artifact-names.cjs)和 [Linux 安装约定](../LINUX.md)。以下两架构的出包、覆盖及降级验收只决定 Linux 这一批能否放量，不阻塞 Windows 和 macOS 首批发布。最终 Linux 实测环境后期再定。

1. x64 只取 `latest-linux.yml` 对应的 `xingmang-ai-manager_<版本>_amd64.deb`，arm64 只取 `latest-linux-arm64.yml` 对应的 `xingmang-ai-manager_<版本>_arm64.deb`。逐份核对清单原件及目标架构，发布与恢复归档时按第 2.2 节第 3 项逐包验证 SHA-512 和双签。`0.2.27` 起客户端先核实盘 deb 的 SHA-512，再按[签名校验](../../electron/update-package-signature.ts)只认本站 `xm` 的 v2。只有 `resources/package-type` 为 `deb` 才用系统安装器，其他情况停在 `manual`，引导下载。实测错架构、错站、改包和缺签均在交给安装器前拦住。
2. 两个架构各跑 `0.2.27 → 本批最新 1.0 → 0.2.28`、`0.2.28 → 本批最新 1.0 → 0.2.28`。在线升级按[现有交接流程](../../electron/linux-update-handoff.ts)将已核验的包复制到用户专属目录，复核摘要后交给系统安装器。另测离线覆盖。核对最终 deb 的依赖和系统源，装后核验原生模块、实际库版本及沙箱。保留包名、`/opt/xingmang-ai-manager`、原数据目录及启动入口。安装授权交给系统，应用始终以普通用户运行，不关闭沙箱。按架构分别留存 deb 内容、启动、沙箱和隔离副本卸载的验证结果。
3. 按第 4 节撤回后，[更新器](../../electron/updater.ts)只在已验签的保护命中本机平台和当前坏版本时允许降级。现有通用降级下限为 `0.2.22`，1.0 须另限本次已核验的同站、同架构 `0.2.28`。重验归档摘要和本站签名。模拟撤回已传播但镜像仍提供 `0.2.27` 或其他低版本，拒绝安装。未命中撤回也不降级。交接后退出应用。由系统包管理器明确允许降级，原地覆盖，不卸载、不清数据。依赖不满足或交接方式均失败转 L2，用户取消则保留现状。交接成功只表示安装器已接手。查系统包版本和重启后的应用版本，逐项通过第 3 节的数据、账号与交付复核，才登记恢复成功。
4. **分开验两条交接路径。** 图形安装器打不开时，当次转终端 1 次，失败再打开文件夹。图形窗口已打开但未装上，原版重启时只提示，启动终端 0 次。再次点安装或确认重试才转终端 1 次。两条路径均由客户授权，按[安装交接](../../electron/linux-deb-update.ts)记录结果。换版成功后核验暂存清理。
5. **确认仍用原库。** 内部 `productName` 为 `xingmang-ai-manager`，桌面名「星芒AI管理工具」。复查 `/usr/bin/xingmang-ai-manager`、桌面入口和深链。默认目录和自定义 `userData` 各跑一次，工作台用实际目录下的 `orca/`，不另建库，不动外部 `~/.orca`。无可用密钥环时按 `session-only` 验收，重启需重新登录且旧文件不变。

## 3. 发布前准备和放量顺序

1. **先备退路。** `main` 从已复核提交出本批所需的 `0.2.28` 正式包，按第 1 节实现识别并冻结跨版样本。按第 4.1 节本批清单（第一批双站四份，第二批 `xm` 两份）逐项预置独立的版本化安装包和同站 `manifests/0.2.28/<清单文件名>` 原件，锁定原始清单、大小、摘要、签名、来源提交、构建编号和直链。现有发布流程归档旧根和新清单时直接复制，须先补只归档不切根的步骤。已冻结的同一归档核对后直接复用，异件或归属不明立即停写，禁止后续同名覆盖。即使在线根清单仍是 `0.2.27`，也须在演练环境逐份读回，逐项验证安装包并真实覆盖安装。本批缺归档、签名、所需架构、同站直链或回执识别均停。
2. **双向覆盖。** 第一批 Windows、macOS 分站做，第二批 Linux 双架构在 `xm` 各做 `0.2.27 → M0 空壳 → 0.2.28` 和 `0.2.28 → M0 空壳 → 0.2.28`。用兼容样本先跑第 1 节，收件箱接通后用真实接口的隔离替身重跑，最终再换成本批拟发布的 1.0 成品。按平台覆盖空格路径、标准用户、跨盘媒体、系统代理残留、离线手装和 Mac 三组。前后比对身份、登录态、同账号余额、旧画布、聊天、交付记录、CLI、快捷方式和独立原版。不得清数据、切账号域或将新项目写回老库。
3. **轻推可选。** 只可给本批平台的在线老客轻推已验证的 `0.2.28`，由该版在后续升大版本前给 10 秒专属提示。原装 `0.2.27` 既有提示文案固定，标准账户及 Mac 闲时无窗路径可能跳过。禁止用 `minimumVersion` 强迫先经过过渡包，最低版本要求会绕过放量，且根清单一旦切换无法保证先拿到 `0.2.28`。
4. **直升必保。** 1.0 首启欢迎卡覆盖离线、跳级和手装老客，明确变化、旧作品只读入口及 7 天内可直接取用的同站 `0.2.28` 经典版链接。欢迎卡不依赖工作台、画布、语音或电脑操控可用。超过展示期也不删除回退档案或历史库。
5. **两批分别演练、审批和放量。** 各批完成第 4–6 节适用项并核对 03、04、10 的对应证据。显式选择[发布工作流](../../.github/workflows/publish-release.yml)的平台，不用默认的 `platforms=all`。本批清单必须同版且缺一不可，另一批只比对切换前后的原始摘要和对象版本，不要求跨批同号。

   - **第一批 `platforms=both`**。只核验并切换 `xm`、`api` 两站 Windows 和 macOS 的四份根清单。确认 `xm` 的两份 Linux 根清单零写入，两架构 `0.2.27`、`0.2.28` 客户的更新与使用不受影响。
   - **第二批 `platforms=linux`**。按当时最新的 1.0 定版提交重新核对版本、标签和审批。若该版本已发过，须使用原标签对应的同一提交。核实 `XINGMANG_PUBLISH_LINUX=true`、无生效的 `LINUX_PUBLISH_HOLD`、两架构构建成功且第 2.5、4.3 节通过。只核验并切换 `xm` 的两份 Linux 根清单，确认前四份根清单和 `api` 状态零写入。开关未开时只出包，不能记为已发布。

   各批先在内部通道运行 3–5 天，5–10 位真实非技术付费客户盲测，回滚复验通过再按审批比例逐级放量。每级先核对受影响站点、样本、失败数、回退可用性和 1 分钟熔断值守。发现扣费重提、数据损坏、错站、身份变化、不可启动或回退失效时停止晋级并进入第 5 节。

### 3.1 发布保护与功能开关分开验

[现有解析器](../../electron/service-status.ts) 的 `releaseGuardFields` 与 v1 `releaseGuardSignature` 保持逐字兼容。`badVersions`、`badVersionPlatforms`、`rollout`、`minimumVersion`、`minimumVersionPlatforms`、`updatedAt` 沿用原格式、签名载荷和验签流程。功能开关不得加入这份签名。

**先验证 `service-status.json` 的平台范围。** 每站分别核对签名前的变更和签后读回结果，覆盖发布、调比例、停推、撤回及解除。

- 第一批两站的 `rollout.platforms` 只列 `windows`、`mac`，第二批只在 `xm` 列 `linux`。若经另行批准设置 `minimumVersion`，`minimumVersionPlatforms` 同样限定本批平台。对应的 `service-status` 输入后缀分别为 `@windows|mac` 和 `@linux`。禁止省略范围或用全站清空代替单批解除。
- 第一批用 Linux 两架构的 `0.2.27`、`0.2.28` 隔离样本分别验证启动、自动检查与手动检查。原放量和最低版本要求不变，不提示升级至未发布的 Linux 版、不强制更新。第二批反向验证 Windows、macOS。
- **发布选项不能保证上述隔离。** [放量脚本](../../scripts/release-rollout.cjs)在目标版本首次发布时可写入无平台限定的比例或清掉旧规则，同号补发时可能沿用或合并已有范围。每站只有一条 `rollout` 和一个最低版本。[状态工作流](../../.github/workflows/service-status.yml)设置最低版本时，即使带平台，[校验脚本](../../scripts/service-status.cjs)也会对照本站所有已发布清单。Linux 还在旧版时不得绕过校验抬高下限。切根前须补齐并验证按批写入和保留其他平台规则的能力，无法同时满足时停止该项变更，放量隔离未通过则本批不切根。

[更新器](../../electron/updater.ts) 直接应用 `serviceSwitchesPatch`、[本地缓存](../../electron/service-switches-store.ts) 缺开关时间戳，**修复前不能依赖远程熔断**。实施要求如下。

- 保留顶层 `featuresOff`、`paymentMethodsOff`、`knownIssues`，新增 `switchesUpdatedAt` 和独立 `serviceSwitchesSignature`（v2）。按站点隔离。建议 v2 签名载荷为 `xingmang-service-switches/v2\n` 加 `canonicalJson({site,switchesUpdatedAt,featuresOff,paymentMethodsOff,knownIssues})` 再加 `\n`，以 UTF-8 编码。`site` 取自身包的 `xm` 或 `api`，时间为 UTC 毫秒 ISO 字符串。沿用 `service-status.ts` 的规范 JSON 和内置发布公钥列表，冻结跨站正反样本。禁止把 v1 的 `updatedAt` 当开关时间。
- 启动先验本地最近有效快照。只有验签、字段、范围均有效且时间严格更新的完整快照，才按站点串行比较并原子持久化时间、内容和签名，再应用。同时间同内容幂等，同时间异内容告警。旧、缺项、损坏、过期响应和写盘失败都不能清掉禁用状态。解除必须有更新的已签显式空数组或明确删去目标项的完整快照。两套验证相互独立，一侧无效不抹掉另一侧的有效保护。
- [现有枚举](../../electron/remote-features.ts) 不含所需五项。`remoteFeatureIds` 的五个新增名称已定稿，M0-08、[M0-06 的 O-06-02](https://github.com/xufei5620/xingmang-ai-manager/pull/2564) 与 M0-10 统一使用 `orca-workbench`、`canvas-runtime`、`computer-use`、`speech-local`、`remote-control`。对工作台、画布、电脑操控、离线语音、消息遥控逐个验证入口和后台执行均受控，禁用时停止相关新操作并保留可恢复现场。熔断须在新请求发出前执行，登录、基本 CLI、已扣费单据的只读找回、查账和回退保持可用。
- 同一份状态样例交给未改造的 `0.2.27`、`0.2.28` 与 1.0。旧版仍采纳新 `badVersions`，新版在直连与 CDN 乱序、重启后旧响应晚到时保持禁用，再用更新快照单独解除。分别损坏两种签名，核验相互独立。禁止把旧版未验证 v2 说成已支持新熔断。第二批另对 `linux`、`linux-x64`、`linux-arm64` 分别核对 `badVersionPlatforms`、`minimumVersionPlatforms` 与 `rollout.platforms`。在两种架构的 `0.2.27`、`0.2.28` 上验证目标与非目标的实际检查结果。

## 4. 精确撤回一批发布

**旧工作流须先补齐批次校验。** [现有回退流程](../../.github/workflows/rollback-release.yml)只收 `to_version` 与 `site`，遍历所选站点的根清单，并按裸版本撤回。[planPlatform](../../scripts/rollback-release.cjs) 会拒绝低于目标的根清单，也会把高于目标的未知修补版视作可回退。直接按站回退可能被仍在 `0.2.27` 的 Linux 挡住，或在回退 Linux 时误退 Windows 和 macOS。各批放量前须实现本批范围过滤、批次预检、按平台撤回和条件写入。只对获准且命中的根调用 `planPlatform`，保留 `live < target` 拒绝保护。

### 4.1 原始证据和判定表

发布前创建不可变的受信发布记录，**两批分别生成唯一 `releaseBatchId`**，同版本或相同字节重发也要另建批次。先固化完整计划，再切任何根清单。每次根写入要把批次和清单作为同一对象版本发布并验证，不能仅靠可独立覆盖的旁路文件猜归属。

按[发布流程](../../.github/workflows/publish-release.yml)的站点和清单循环，**每批只按本批顺序切根**。每份 macOS 清单包含两个架构，整体切换。Linux 两个架构同批、各有一份根，`api` 无 Linux 清单。

| 批次与批内顺序 | 站点与平台 | 根清单 | 同站回退归档 |
| --- | --- | --- | --- |
| 第一批 1 | `xm/windows` | `latest.yml` | `manifests/0.2.28/latest.yml` |
| 第一批 2 | `xm/mac` | `latest-mac.yml` | `manifests/0.2.28/latest-mac.yml` |
| 第一批 3 | `api/windows` | `latest.yml` | `manifests/0.2.28/latest.yml` |
| 第一批 4 | `api/mac` | `latest-mac.yml` | `manifests/0.2.28/latest-mac.yml` |
| 第二批 1 | `xm/linux-x64` | `latest-linux.yml` | `manifests/0.2.28/latest-linux.yml` |
| 第二批 2 | `xm/linux-arm64` | `latest-linux-arm64.yml` | `manifests/0.2.28/latest-linux-arm64.yml` |

- **第一批预检四份，第二批预检两份。** 本批逐项核验新旧清单、归档及安装包，齐备后上传并复核本批安装包，按第 3.1 节签署并读回本批站点放量状态，再按表切根。批外清单只做前后对照，不要求其提供本批版本、制品或回退归档。第一批对照 Linux 两份，第二批对照 Windows、macOS 四份和 `api` 状态。当前工作流的切根循环只处理产物目录中存在的清单，批内完整性和批外零写入须另行核实。
- 第一批放量前须按第 2.3 节为 `rollback-release.yml` 补齐两站 `latest-mac.yml` 的双签校验。`sign` 在回退档案冻结前完成，撤回时只对冻结原件执行 `verify`。首写前按本站逐项验两签、核对双架构包的 SHA-512 和完整清单摘要。任一失败即停写，不重签、不改写归档。
- 批内每项记录站点、平台、根键、切前版本与完整摘要及原对象版本、预期坏版本、批次 ID、将发布的完整摘要、回退目标版本与归档完整摘要、归档批次及制品核验凭据。切后记实际对象版本。清单摘要为**最终发布原始字节的 SHA-256**，包含签名、系统下限、放量和其他元数据，禁止只比 `files[]`、重排 YAML 或忽略空白。另验清单内每个安装包的 SHA-512 和签名。
- 值班人指定获准撤回的批次、站点、平台和唯一坏版本，例 `1.0.0 → 0.2.28`。共用发布、状态修改和回滚互斥锁。按本批可信记录从源站复核本批根、状态、对象版本和归档，再按下表判定。批外根与状态以本次操作前最新的可信记录为准，只读留样。其他批次有过获批更新的，按更新后的记录比对。禁止临时把线上内容当成预期。任何一项无法验证，整个计划在首写前停止。

| 本批当前根清单 | 单项判定 |
| --- | --- |
| 切前 `0.2.27`，版本、原摘要和对象身份均未变 | 未切换。跳过，不升级、不撤回、不改状态。 |
| 已为 `0.2.28`，与批准的切前状态或已恢复归档的身份及摘要吻合 | 已就位。跳过，不重写、不刷新时间戳。 |
| 精确等于获准坏版本（例 `1.0.0`），站点、平台、批次、完整摘要及当前对象身份都可证 | 仅在本次授权范围内才进入撤回集合，范围外只读保留。命中项另经原 `planPlatform` 和备份校验确认目标严格更低。 |
| 其他版本、同版本不同批次、同批次不同摘要、归属不明或读失败 | 立即停写，报告差异并交主控核对。禁止将未知版本加入 `badVersions`。 |

### 4.2 执行、重试和验收

1. 先输出本批只读计划，第一批列四项，第二批列两项，另附批外只读对照。**撤回集合为空时跳过所有写入。** 若有过本次撤回，即使最后一次写成功后中断，仍须执行步骤 4 的只读复验。保护缺失或未传播时保持未决并进入 L2。对有命中项的站点，按实际命中项确定停推范围及 `badVersionPlatforms["1.0.0"]`，第一批只选 `windows`、`mac`，第二批只在 `xm` 选 `linux-x64`、`linux-arm64`，Linux 两项均命中且均获准时可用 `linux`。事故专用 `featuresOff` 的每一项也必填 `versions:["1.0.0"]` 和本站实际命中的 `platforms`，省略会扩大生效范围。按第 3.1 节保留其他平台的放量、最低版本、无关字段及已撤回范围，不得把未知平台写成全平台。若无法表达所需范围而不影响其他发布，停止交主控。
2. **先停推撤回，再恢复根。** 每次写前重读源站，核对所有尚未处理项和已处理项的预期状态。按第 5 节签署并条件写受影响站点状态，读回验签，才条件替换该站匹配的根为已验归档原始字节。用对象版本或能覆盖批次变化的条件写，禁止只凭对相同内容不变的 ETag。无法保证并发隔离、条件不满足或重读不符时停止，不强写。
3. 每个对象原子替换，**本批各项之间没有全局原子承诺**。按批次记录每次条件、结果、对象版本和读回摘要。写入超时先读回判断，再决定是否继续。中断后重做本批完整预检和批外对照，已满足的状态不重复签写，已恢复根不再写，不能因集合缩小清掉已生效的撤回。状态发布成功而根恢复失败时保留保护，切换 L2。
4. 复核源站、镜像与更新线路的真实读取结果。根和签名状态任一未传播都不得宣称完成。验证未升级用户拒装坏版，已升级用户能退，未命中平台和站点无额外写入。复查批外根的摘要与对象版本未变，核验故障开关不影响其他修补版、`0.2.28` 或无关平台。保存脱敏审计表，包含版本、批次、前后摘要、对象身份、执行时间、操作者和未决项。

**必演反例**　本批从全 `0.2.27`、部分或全部 `0.2.28` 开始。第一批在切完 1、2、3、4 份根后分别中断并撤回，Linux 两份保持原状。第二批在切完 1、2 份后分别中断并撤回，前四份保持各自已发版本。覆盖任意获准子集、写完状态中断、任一根恢复后中断和重跑。以撤回 `1.0.0` 为例，分别对本批 `[1.0.1, 0.2.28, 0.2.28, 0.2.28]` 和 `[1.0.1, 0.2.28]` 重跑两次，断言修补版不入撤回名单、根不降级、其余项零改写。另测未知项放在本批最后、同字节换批次、预检后并发发布。第一批再测同版本只改 Darwin 字段。预检发现冲突时全部零写入，执行期间发现冲突立即停止后续写入并记录已完成项。

### 4.3 只停 Linux 的演练

**Linux 第二批放量前必补，不作为 Windows、macOS 首批放行条件。** [当前站点状态](../SERVICE-STATUS.md)支持按平台撤回，但只有一条 `rollout` 规则。用 Linux 的 0% 覆盖它会丢掉 Windows 和 macOS 的放量条件。现有[回退流程](../../.github/workflows/rollback-release.yml)按站点执行，也无法只恢复某个 Linux 架构。须先实现独立停推与按批次摘要精确恢复，验证前不得把现有流程当成单架构操作。

1. **只停自动推送。** 锁定 `xm`、目标批次和实际受影响的架构。新流程须保留原有放量规则，按架构暂停目标版本，核对未命中架构、Windows 和 macOS 的有效放量比例、覆盖范围和最低版本要求均未变。只停自动推送时不动根清单。手动检查、最低版本等可能绕过比例控制，须禁止安装时走下一步。
2. **撤回并恢复。** 依第 4.1–4.2 节先预检，再签发撤回保护。下列仅说明字段语义，现有工作流未满足第 4.2 节的条件写要求，不能直接执行。按[现有输入规则](../../scripts/service-status.cjs)，[状态工作流](../../.github/workflows/service-status.yml)的站点明确选 `xm`，保留原 `rollout`（输入留空），`bad_versions` 按命中填写 `1.0.0@linux-x64`、`1.0.0@linux-arm64` 或 `1.0.0@linux`。示例版本换成本批实际坏版本，不得填裸版本、通配符或默认双站。确认受影响客户端自动和手动检查均拒装后，只还原命中项的归档原件。已装坏版按第 2.5 节覆盖降级。
3. **第二批刚切完第一份即中断。** 仅 `xm/linux-x64` 已切时，只撤回 x64 并恢复 `xm` 的 `manifests/0.2.28/latest-linux.yml`，arm64 保留切前版本。再测两份都已切后只撤 arm64、两架构都撤、尚未切任何 Linux 项，以及状态写完后中断再执行。逐次比较未命中根的原始摘要和对象版本，四份 Windows、macOS 根清单与 `api` 状态均为零写入。若独立停推不可用或无法证明范围，禁止改写全站规则，停止放量操作并转 L2。
4. **跨批版本另验。** 构造 Windows 和 macOS 已发 `1.0.0`、Linux 跟发 `1.0.1`，仅 x64 已切的现场。首次只恢复 x64，另五份零写入，重跑包括状态在内零写入。再把命中根替换成同版本异摘要、异批次或更新的 `1.0.2`，全计划首写前停止。另测两批同版但批次不同，撤回两份 Linux 根时不扩大撤回范围，Windows、macOS 放量比例和根均不变。

## 5. 应急值守卡

| 时限与责任 | 动作 | 退出条件 |
| --- | --- | --- |
| L0 客户端启动 | 同一版本连续两次启动失败，第 3 次只启动最小核心。成功到达可操作状态才重置失败计数。保留登录、基本 CLI 和同站 `0.2.28` 一键回退，绕开故障模块。Linux 提供 L2 的同架构安装包与系统降级步骤。 | 人工制造两次失败，断网也能看到恢复指引。验证经典版可用且不清账号、不改旧库。 |
| L1 发布值班人，1–5 分钟 | 锁住发布，记录批次并执行第 4 节预检。仅对获准且已命中的平台停自动放量。拒绝手动安装还须按平台撤回，Linux 按第 4.3 节执行。排除冲突的强制最低版本要求。按需单独熔断故障模块。完成状态验签与归档替换。 | 分别实测正常自动、人工检查、已下载待安装、已装坏版。单独 0% 仍允许人工检查。撤回后手动也拒装，已装坏版可按站点退回且通过版本下限及安装校验。 |
| L2 客服与下载页负责人，30 分钟内 | 立即准备分站、分平台及架构已验的 `0.2.28` 经典版直链、系统要求和不卸载覆盖步骤。Linux 仅提供 `xm` 对应架构的 deb 和 `sudo apt install -y --allow-downgrades <绝对路径.deb>` 指引，仅用于已核验归档。同步官网、镜像与客服。断网用户可用已核验的离线安装包。 | 仅撤 Linux 时保持 Windows、macOS 下载按钮不变。分站复点直链，核对安装包、登录态、余额、旧作品、交付记录及代理结果。回退失败保留现场，禁止建议删除用户目录或重提付费生成。 |

**结束条件**　主控收到本批各项实况、批外零写入证据、各版本安装与回退结果、未决账号或任务数量及现场负责人，确认用户能继续工作后才能结束值守。修补版用新批次单独审批，禁止旧计划顺带撤回或自动解除保护。

## 6. 验收记录

按批记录，只用本批适用项判定放行。第一批验两站的 Windows、macOS，并确认 Linux 旧客不受影响。第二批验 `xm` 的 Linux 双架构，并确认两站 Windows、macOS 不受影响。每行附站点、平台及架构、系统与内核、源版和目标版、构建提交、批次、时间、脱敏日志或截图、执行人及结果。失败和未跑分记。单元测试、离线模型、正式签名包验证与真机演练分别记录。

| 记录 | 通过标准 |
| --- | --- |
| R1 交付与历史 | 第 1、2.4 节的跨版断点、101 单、切号、只读对照和旧任务零新增付费生成全部通过。 |
| R2 成品与覆盖 | 第 2、3 节本批各站正式归档可用，身份连续，服务资源互换被拒，双向原地覆盖且独立安装不受影响。第二批按第 2.5 节分别核验两种 Linux 架构的包内检查、普通用户装后验证、安装器重试次数、原目录复用与无密钥环重登。 |
| R3 Mac 分组（第一批） | 两站架构合并、在线与离线分测、13.4 联动规则及 13.5+ 已有守护拒绝降级全部有真机证据。两站两架构的完整双签包通过本站 v2 和原生验签后可安装。分别篡改 `files[]` 的 SHA-512、跨站重放、移除 v2，1.0 Mac 均须在交给 Squirrel 前拒装。本站 v2 有效但 Squirrel.Mac 原生验签失败也须拒装。任一架构缺 v1 或 v2，合并脚本拒绝交付，发布与回退均不得切换清单。 |
| R4 状态兼容 | 第 3.1 节同份样例跨版验证、两路乱序与重启、逐项开关和新戳解除通过。第一批记录 Linux 两架构 `0.2.27`、`0.2.28` 不受影响，第二批记录 Linux 两架构的平台限定、最低版本、放量与撤回结果。 |
| R5 回退与应急 | 第 4、5 节部分发布、重跑、修补版保护、并发拒写、三级应急及客服直链演练全部通过。第一批保持两份 Linux 根清单及原放量、最低版本不变。第二批第 4.3 节的单架构与双架构恢复均保持 Windows、macOS 放量比例、四份清单和下载入口不变。 |

**本次 M0 文档交付不代表 R1–R5 已通过。** 最终系统阈值、正式归档与平台实测证据仍待确认。哪一批缺少适用的放行项，就暂停该批。
