# 经典版 0.2.28 的作品找回与跨版本验收

适用 [M0-11](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7941647915)。与工作台共用的规则见 [存储与 I8 契约](https://github.com/xufei5620/xingmang-ai-manager/blob/v1-orca/docs/1.0/04-storage-and-i8-contract.md) 和 [升级回退 SOP §1、§2.3](https://github.com/xufei5620/xingmang-ai-manager/blob/v1-orca/docs/1.0/08-upgrade-and-rollback-sop.md)。本页记录经典版已实现的读写格式，方便工作台写入端和验收人员逐项对齐。

## 两条使用路径

- 一直使用经典版的账号，确认没有接管痕迹后，沿用原任务队列和作品库。
- 进入过新版的账号，登录、补存定时器、打开视频和手动重试共用同一套回执。已交付的按回执定位，未取回的视频只查旧任务、下载成片。缺证据时保留记录并提示待核对。新建视频走分开的 `*-video-tasks-after-takeover` 队列，新的暂存图使用 `ai-unsaved-images-after-takeover`。两者都留在各自的站点目录。

## 退回后检查更新

按 [M0-11b](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8082537062)，0.2.27 可以直升 1.0，0.2.28 留作退回。两端要沿用同一数据目录，工作台启动时也要把实际运行的版本写进 `last-run-version.json` 的 `lastRunVersion`。

首次退回时，经典版先把来源版本写入同目录独立的 `rollback-from-version.json`，格式为 `{"version":1,"rollbackFromVersion":"1.0.0"}`。保存成功后，才用历史格式 `{"version":1,"lastRunVersion":"0.2.28"}` 更新上次运行记录。两份文件分别原子写入。第一步失败，保留原来的上次运行记录供下次重试。正常升级不会创建退回记录。

历史版即使整份重写 `last-run-version.json`，再次启动、换到中间版本或连续退回也会保留最高的退回来源。实际运行到该版本或更高版本时恢复正常更新，确认上次运行记录已记下本次版本后才清除独立的退回记录。断点和历史版本覆盖用例见 [版本记录测试](../electron/installed-release.test.ts)。

- 启动和每 3 小时的检查仍照常读取清单。清单版本不高于退回来源时不提示、不下载。更高版本只提示，等客户点下载和安装。期间不显示自动更新开关，保留原设置。
- 客户可在「设置 › 版本更新」主动检查、下载并确认安装。手动操作仍受撤回名单、系统兼容性和验包规则约束。本机低于发布者要求的最低版本或本机版本被撤回时，原有强制更新和撤回处置优先。
- 在隔离环境从 1.0.0 退回，保持自动更新原本开启，再重启两次。每次启动和经过 3 小时后的检查都应看不到 1.0.0 的更新提示，安装包下载次数为零。清单换为 1.0.1，确认只提示。分别对两个版本演练主动检查、下载和安装。离线模拟见 [更新器测试](../electron/updater.test.ts)，实际覆盖安装另验。

## 工作台写入端的互读条件

`<owner>` 为 `xm-account/user-<数字>` 或 `api-account/user-<数字>`，分别对应 `solov` 和 `solov-api`。`userId` 存十进制字符串。两站同号也要分开。回执只记录归属、关联标识、提交阶段和定位证据，不写密钥、临时 URL、绝对路径或提示词。

| 位置 | 写入约定 |
| --- | --- |
| `userData/recovery-inbox/v1/<owner>/` | 先建空 `records/` 再提交 `state.json` 的 `scanning`。回执按 `records/<前两位>/<deliveryId>.json` 分片，登记完整后转 `active`。文件必须通过 [v1 解析器](../electron/recovery-inbox-v1.ts)，逐笔按版本更新。 |
| `userData/media-roots/v1/<owner>/` | `roots.json` 存唯一活动根、按新到旧的只读根、代次及位置。`locations[].volumeId` 取 `String(fs.lstatSync(customRoot, { bigint: true }).dev)`，`pathHint` 用相对卷根的路径，分隔符为 `/`。搬家期间保留 `transaction.json`，回退版见到它暂停发布。 |
| `<customRoot>/.xingmang-media-root.json` | 仅 `version: 1`、`rootId`。不凭盘符认领目录。 |
| `<customRoot>/<owner>/manifest.json` | `version, siteId, userId, rootId, generation, predecessorRootIds`。首次代次为 1，前序根为空数组。活动根的前序列表须与根表的 `fallbackRootIds` 完全一致。预建 `objects/v1/`。 |
| 账号子根的 `objects/v1/<前两位>/<deliveryId>.json` | `version, siteId, userId, rootId, generation, objectId, revision, relativePath, bytes, sha256, deleted, source`。新交付用 `objectId = deliveryId`、`revision = 1`、`deleted = false`、`source = null`。搬入项的 `source` 保留最初的 `{rootId, relativePath}`。遇删除标记、未知修订或不一致时停止，不复活旧件。 |
| 账号子根的 `recovered/v1/<deliveryId>/` | 只认 `<attemptId>.part` 和 `asset.<ext>`。摘要和大小按实际落盘字节核对。临时件与正式件同卷，不覆盖已有文件。 |

写入先取活动账号子根的 `.canvas.lock`，再取收件箱的 `.inbox.lock`。取件期间只持收件箱 `attempts/<attemptId>.lock`，轮询等待不占账号锁。三种锁均使用 [SQLite 排他事务](../electron/recovery-lock.ts)，空文件常驻，进程退出由系统解锁。两端必须使用相同锁协议。读取时跳过符合规范且已核验的暂存 JSON，只有临时件而缺主件时不能按未提交处理。

下载完成时若另一进程正持有账号锁，先释放本轮拿到的账号锁，保留尝试锁，在账号队列外短暂退避并按原顺序重取。只重试尚未进入写入步骤的锁冲突。每次都要复核会话和取消状态，进入写入步骤后不得自动重放。持续争用超过重试上限则交还尝试锁，保留 `pending` 供后续核对。验证时让第二进程在第一进程收到最后一块数据时争同一笔，短暂冲突消退后应只下载一次、发布一次，新增生成请求为零。

## 冻结两站回退档案

1. 经典版 Mac 主包继续兼容 macOS 13.0。两种构建方式都检查清单的 Darwin 下限 `22.0.0`。它只描述经典版，客户机是否能下载 1.0 另用产品版本判断。1.0 最终门槛须由对应的双架构实测决定。
2. [发布作业](../.github/workflows/publish-release.yml)在取得改名后的两套 Mac 产物后，按站核对版本、两架构 ZIP 最终文件名、字节数和 SHA-512，逐项签发 v1 与本站 v2。私钥只给签发步骤。另一步用内置公钥验签，记录最终 YAML 原始字节的 SHA-256。系统下限和空白的变化也会改变此摘要。0.2.28 客户端仍由 Squirrel.Mac 做原生验签。
3. 0.2.28 的 Windows、Mac 版本化制品和清单采用[条件写入](https://developers.cloudflare.com/r2/api/s3/api/)，发布机需支持 [AWS CLI 的 `put-object --if-none-match`](https://docs.aws.amazon.com/cli/latest/reference/s3api/put-object.html)。同名时只读回对比，字节不同就停止。Mac 两站归档读回验证后才可切根清单，根清单切换后再验。COS 同步复用已签的版本化 Mac 归档。保留发布作业摘要中的站点、版本、清单链接、字节数、提交、运行编号和摘要，另存签名包及真实覆盖记录。
4. [回退作业](../.github/workflows/rollback-release.yml)切换 Mac 时，按站从经批准的原始发布记录填写 `xm_mac_sha256`、`api_mac_sha256`。未切换 Mac 的站点无需填写。须在写入前验证清单原始摘要、本站两项签名、安装包和差分文件。0.2.28 的 Windows 与 Mac 待切换清单均须预先双签，不能靠事故时补签。旧的未签 Mac 归档也不能用来切换。

这里冻结的是版本化文件。根清单批量切换时的条件写入、批次日志与中断续做仍按升级回退 SOP 独立验收。发布前还需核对两站对象存储权限和真实客户端行为。

## 生成本地验收用的版本说明

0.2.28 是这次回退的目标版本。功能分支保留基线版本号，单独修改版本号会使随包说明仍指向 0.2.27。整版定稿由主控按[发版步骤](RELEASING.md)处理。

本地预演请在独立副本里操作。`npm run changelog:collect` 会汇总并移除副本中的全部待发布分片。

1. 将 `package.json`、`package-lock.json` 顶层和锁文件的 `packages[""]` 中的版本一起升到 `0.2.28`，保留原应用名称与标识。
2. 在副本里执行 `npm run changelog:check` 和 `npm run changelog:collect`。将 `release-notes.md` 的新首节标题从「未发布」改为 `0.2.28`，把 `CHANGELOG.md` 的 `## Unreleased` 替换为带日期的 `## 0.2.28`。保留旧版正文和标题。
3. 执行 `node --test --test-concurrency=1 scripts/extract-release-notes.test.cjs scripts/verify-release-environment.test.cjs scripts/bundle-release-notes.test.cjs`。核对随包说明只含本版条目，包括作品找回和 Mac 兼容提示。此步骤不签包、不上传，也不触发发布工作流。

## 怎么试

1. 在隔离测试机记录站点、账号、旧项目、历史对话和作品清单。先用同站 0.2.28 覆盖 0.2.27，不卸载。打开首页确认版本，核对原登录、旧作品和普通新建流程。再从相同快照单独演练直升 1.0 后覆盖回 0.2.28。
2. 在隔离副本预放一张实盘暂存图、画布与剪辑各一笔视频、一个未返回任务号的请求。分别在只剩临时件、正式件刚发布、清单已写但回执未提交时中断。回到经典版登录，进入视频剪辑或原聊天重试。应能打开同一成片，暂存图保留原件，未知请求显示待核对。
3. 再完成 101 笔，重试第一笔，同时触发登录、定时续查和两个窗口。用测试服务记录请求，旧任务新增生成 POST 须为零。对照同一交付号只有一件成品。核对旧任务表、暂存图的原始字节和目录项均未变。
4. 分别检查切号后切回、同号双站、拒绝访问、取消、断盘、空间不足、清单损坏、删除标记和缺失旧项目。不得换盘续写、重建旧项目或把未确认请求当作新购买。恢复可用条件后重登并重试。
5. Mac 两种架构分别测启动、定时与手动检查。macOS 13.0–13.3 遇 1.0 应显示中文留用提示，下载次数为零。13.4 及以上仍须通过正常更新校验。读不到产品版本时暂停跨版本下载。另测经典版补丁、离线覆盖及两站正式包的签名验证。

[离线集成样本](../electron/recovery-inbox.test.ts) 使用临时目录和模拟响应。签名包、平台兼容性、覆盖安装、真实断电与工作台写入端互读均须独立留证。此项交付不切换线上版本，不启用强制升级。
