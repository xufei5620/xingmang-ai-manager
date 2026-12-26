# M1-18a 分批发布和撤回的离线演练

适用 [#2562 的工具范围](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8015424926)、[直升和撤回要求](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8082537062) 和 [08 第 4 节](https://github.com/xufei5620/xingmang-ai-manager/blob/9642cf718741e6e7dd4d63dbf0f531e13504693b/docs/1.0/08-upgrade-and-rollback-sop.md)。**0.2.27 直接升到本批 1.0，0.2.28 仅作回退档案**。08 第 3 节中有关轻推过渡版的旧建议不适用。

[执行器](../scripts/release-batch.cjs)只有注入式存储接口，仓库提供[内存测试桶](../scripts/release-batch.test-support.cjs)，没有接生产上传、GitHub Release、教程下载或工作流。不要用现有的按站回滚操作代替按批次撤回。真实存储的并发保证、双站和镜像传播、签发权限、两种系统的原生签名和实际安装仍须独立验收。

## 本地复验

在已有项目依赖的副本中运行。用例生成一次性测试密钥，不需要发布凭据。

```sh
node --test --test-concurrency=1 scripts/release-batch-manifest.test.cjs scripts/release-batch-status.test.cjs scripts/release-batch.test.cjs
node node_modules/vitest/vitest.mjs run --no-file-parallelism electron/release-batch-compatibility.test.ts
```

## 审批和执行

1. 第一批 `desktop` 依次核对 `xm` 的 Windows、Mac 和 `api` 的 Windows、Mac。每份 Mac 清单包含两个架构。第二批 `linux` 只核对 `xm` 的 x64、arm64。另一批的根和未涉及的站点状态只作对照。批次号不能跨批或重发复用。
2. 从独立可信的发布记录取得 `record`。已存在的对象必须有有效的 `versionId`、`batchId` 和最终原始字节的 `sha256`。记录、当前对象、历史原件和写入回执中出现字符串 `"null"` 或 `"undefined"` 均停止。仅准许未发布的批外 Linux 根有明确的 `live: null, absent: true`。只有确定不存在才返回空，读取失败必须抛错。
3. `record.roots` 按站点和清单名索引，如 `xm/latest.yml`。本批须提供带版本的 `live` 和同站 `archive`。1.0 操作另需切前记录 `before`，已发布或准备放量的根另需批准的 `candidate` 摘要和批次。Mac 候选和回退清单各自记录批准的 Darwin 下限。切前版本为 0.2.28 时，`before` 也要记录下限 `22.0.0`。两站须各自核验这份旧清单的双架构签名及下限，即使尚未切根、归档已验过也一样。0.2.27 按原规则核对版本和原件。制品的 `record.artifacts` 另记字节数。仅创建尚未冻结的归档时将对应对象的 `versionId` 置空。
4. `request` 指定 `mode`、操作号 `operationId`、操作者代号 `operator`、UTC 毫秒时间 `effectiveAt` 和明确的根键数组 `targets`。待归档或待发布的清单在 `staged` 中，按根键取原字节。首次调用 `await runReleaseBatch(input, host)` 只读，核对 `items`、批外对象对照 `controlEvidence`、`hits`、`guards`、`remaining`、`writeMode`。计划摘要 `digest` 绑定本次预检内容，授权和身份校验另由外层负责。
5. 仅在假桶中用批准的 `digest` 作第三个参数，锁内重新预检。写前重读所有对象，把将写入的目标放在最后读取。写后按独立回执核对历史版本和源站当前值，再核对传播。各对象分别替换，整批不会同时完成。

| 操作 | 写入和限制 |
| --- | --- |
| `archive` | `record.version` 只能是 `0.2.28`。先核验完整制品，先存包再存同站 `manifests/0.2.28/<清单>`。第一批含两站的安装程序、双架构 ZIP、对应差分文件和双架构 DMG。第二批含两个 deb。已冻结对象只复验，缺件、异件或不明占用均停止。根、放量、最低版本、教程下载和 GitHub Latest 保持不变。 |
| `rollout` | 面向 1.0 正式版本，只写获准的平台状态。切根前验证本批新旧清单和归档，在此之外另行执行正式切根。可只填 `percent`，或在已发布根只填 `minimumVersion`。最低版本仍校验本站全部已发布清单，不能降已有下限或强制先装 0.2.28。 |
| `pause` | 只给获准且已切换的平台写当前版本 0%，不改根、不扩大到同批另一架构。手动检查、最低版本和本机版本已撤回时仍可能安装。 |
| `withdraw` | 本批所有归档先验原件和包，第一批两站 Mac 每个架构均验 v1 和本站 v2，不重签。仅已切换且获准的根调用原有 `planPlatform`。先在同一份状态里按命中平台撤回坏版，并为 0.2.28 写 0%。状态验签、读回和客户端检查通过后才恢复同站原件。未命中则不写。 |

## 为什么把 0% 放在状态里

[客户端判断](../electron/updater.ts)对已撤回的本机版本跳过状态中的放量比例，仍会执行更新清单自带的比例。放量只写入签名状态。核验的 1.0 和 0.2.28 清单不得另写 `stagingPercentage`，即使写成 100 也不行。签名状态中的 0% 让 0.2.27 保持原版，已撤回的 1.0 可以退回，用户主动检查也能看见 0.2.28。若 0.2.27 已撤回、会被最低版本强制更新，或目标包已被撤回，整个计划停止。

旧客户端每站只认一条放量规则和一个最低版本。能无损合并的同值范围予以保留。前批放量未结束或前批清单还有限制时，不能挤掉原有保护来启动另一批。单架构停推或恢复无法保留另一平台的有效比例时，停止并交值班负责人，不擅自改成全站规则。事故开关需要独立签名，执行器拒绝借发布保护签名新增开关。

## 中断和存储保证

- 所有操作共用 `update-feed` 互斥锁。假桶从预检到最后复验全程串行，后一次操作必须重新核对当前对象。覆盖用 `If-Match` 和强 ETag，另须在写入时核对原对象版本、批次、摘要。同字节重发可能保留 ETag。归档只许条件创建 `If-None-Match: *`。条件不满足或超时先查回执，不切换到普通覆盖。
- 非归档操作若存储没有条件写能力，只有能证明同锁内排除手工并发修改，且单独批准 `locked` 计划，才允许使用 `putUnderLock`。对象版本、同版本携带的批次、可验证的历史原件和不可变回执仍缺一不可。
- `record.statuses[site].rolloutBatchId` 随状态对象版本和摘要一起核对。只改最低版本时保留原放量归属。撤回产生的 0% 属于回退档案。已有多个批次共用同一保护而无法确定单一归属时，按未知处理，禁止推断。
- 操作账本固定首批记录和批准范围，记录操作者、时间、前后对象身份及未决项。保持已生效的保护。用同一操作号和原始记录重新预检，仅读回核实已经写过的项，余项按原顺序继续。即使最后一次写成功才中断，也要复核源站、镜像、更新线路和回执。批外对照有新的批准记录时重新审批，不得拿当前桶内容冒充切前基线。
- 已登记操作经批准再次执行时，如回执、写后历史版本或当前对象复验失败，追加 `L2` 审计，标明 `phase: reverify`、未确认对象和待重新核对项，停止写入。只读预览、首次预检失败、批准摘要不符均不追加此审计。
- `readArtifact` 在归档时读取待冻结制品，其余操作读取可信制品。`verifyArtifact` 应独立检查安装包来源和签名。`verifyClients` 须检查目标和非目标客户端的自动、手动检查结果。状态已写而根未恢复、回执不明或传播未确认均进入 L2，保留保护并核对同站回退直链。
