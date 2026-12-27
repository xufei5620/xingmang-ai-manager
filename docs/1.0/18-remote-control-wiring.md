# 18 · 手机遥控怎么接进主程序

代码在 `electron/remote-control/`，组装在 `electron/bootstrap/ui-domains/remote-control.ts`。领域、页面、主进程都登记好了，**默认不给客户看**：没拿真的飞书、微信在手机上试过。

## 怎么打开

现在只有一处说了算：`electron/remote-control/offered.ts` 的 `isRemoteControlOffered`。照新手引导预览那样，从源码跑、又写了环境变量才打开，装好的星芒里打不开：

```bash
npm run compile
XINGMANG_UI=1.0 XINGMANG_REMOTE_CONTROL_PREVIEW=1 npm start
```

在真手机上试过、决定给客户用时，把这个函数改成返回 `true`（或者删掉它和两处用到的地方），`offered.test.ts` 跟着改。只能关、不能开的远程开关 `remote-control` 照旧管用。

没开放时，跟没有这一套一样：

- `createRemoteControlRuntime` 第一行就回 `null`，领域名单里没有它，侧栏、应用中心、标题栏都不出入口。
- 不读存下来的登录，不联网，不连飞书、微信，不挡睡眠，不占「只开一套」的那把锁。
- 经典界面那一套照旧，新界面里也照旧。`main.ts` 的 `newInterface` 也问这个函数，不然经典那套关了、新的又看不见，客户就没有遥控可用了。

## `electron/main.ts` 里的几行

经典界面的手机遥控和新的这套用同一份登录、认同一个人；两套都连着时，手机上的一句话会做两遍、扣两次费。少了下面前三处，`ui-domains/remote-control.test.ts` 会红。

1. `createCodexRemote({ … })` 的 `newInterface`：新界面、而且新的这套开放了，经典那套就不自动打开，手动打开、托盘「打开手机遥控」也打不开，并说明到新界面的「手机遥控」里去开。
2. 托盘「关掉手机遥控」两套都关（`sharedRemoteSystemLock.turnOff()`），那一行两套谁开着都看得见。
3. `sharedRemoteSystemLock.subscribe`：新的这套开了、关了，托盘和「下好了」那句跟着变，退出时取消。

另外三处看的是同一把锁：托盘「不让电脑睡着」的原因、闲时装更新（开着时不自己重启，人在外面不一定连得回来）、「不用电脑时会自己装好」那句。

## 跟对话服务的内部入口怎么配合

从 `environment.hostedChats()` 拿 `port('remote')`，类型就是 `electron/native-chat/internal/types.ts`。

- 审批上写着 `complete: false` 的，电脑上也只收「拒绝」。删除、挪动文件，命令出了项目文件夹，都是这样。手机上说「只能拒绝」并写明原因，不叫客户去电脑上处理。
- `complete: true`、手机上又不给同意的（要管理员权限、在网上搜索），说「请到电脑上处理」。
- `writeTargets` 要跟 `approval.files` 一个对一个对得上，手机上才给「同意」。
- `fileChanges` 里有删除、挪动的，列出文件名，只给「拒绝」。
- `folderName` 是命令在哪个子文件夹里运行，`overwritesExisting` 是整个覆盖掉，手机上都写出来。
- 点了同意才发现文件已经变了，对话服务回 `PERMISSION_MODE_UNSUPPORTED`，从那时起只能拒绝。
- 答案交出去、工具没有照样回话时，这一条会先收掉再回错误，手机上说「不确定有没有生效」，不能说成是电脑上处理的。
- 叫停以 `stop` 的回执为准：`toolClosed` 是 `false` 就说没有确认停下。
- 在跑几个由领域自己用 `activeWork` 报（「手机遥控任务」），首页只数客户自己发的。

从真的审批事件走到手机文字的用例在 `hosted-approvals.test.ts`。`real-tools.test.ts` 用真的 Codex 加本机假模型，平时跳过，跑法跟 `electron/native-chat/internal/real-tools.test.ts` 一样。

## 已经定下来的

- 退出软件：先跟手机道别、停下任务，最多等 1.5 秒。没退成时由 `quitAborted` 通知，马上接回来并告诉手机。
- 每分钟最多几次，跟自动任务、邮件、机器人用同一个计数器（`resolveUnattendedParts`）。
- 手机上的「对话」只列手机上开过的。电脑上开的要有完整的文件夹位置才接得上，内部入口现在不给；给了以后填 `listComputerConversations` 就行。
- Windows 上连只读的命令也会来问，手机上会连着收到很多张。对话服务一次只放出来一条，答完一条才来下一条；每条一张卡片、各算各的 10 分钟，点过的只改卡片，不另外发字。
- 在经典界面绑的手机，进新界面以后要在电脑上点一次才打开，之后才跟着「打开星芒时自动打开」走。换绑过别人的也是。
- 打开飞书开放平台的网页走 `createExternalShellLauncher`：以管理员身份运行、或者查不出是不是时交给资源管理器去开。
