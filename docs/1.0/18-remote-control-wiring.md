# 18 · 手机遥控怎么接进主程序

代码在 `electron/remote-control/`，组装在 `electron/bootstrap/ui-domains/remote-control.ts`。领域和页面已经登记，主进程这边**还没有登记**，所以界面上没有入口。照下面的顺序做完再登记。

## 1. 先等内部入口合进来

- `electron/remote-control/hosted-chat-port.ts` 上半部分照 `electron/native-chat/internal/types.ts` 抄了一份只含类型的声明。合进来以后换成 `export type * from '../native-chat/internal/types'`，下面几个别名留着。
- `ui-domains/remote-control.ts` 里的 `RemoteControlEnvironment` 换成 `UiDomainEnvironment`，`hostedChats` 就在公用环境里了。
- 用到的地方：
  - `writeTargets` 要跟 `approval.files` 一个对一个对得上，手机上才给「同意」；没有就只给「拒绝」。
  - `fileChanges` 里有删除、挪动的，只给「拒绝」，并列出文件名。
- 补一条用例：从真的审批事件一路走到手机上的那段字，带 `requires-elevation` 的只能拒绝。

## 2. `electron/main.ts` 要加的几行

**前三处没有就不登记。** 经典界面的手机遥控和新的这套用同一份登录、认同一个人；两套都连着时，手机上的一句话会做两遍、扣两次费。登记了却没加，`ui-domains/remote-control.test.ts` 会红。

```ts
import { sharedRemoteSystemLock } from './remote-control/system-lock'
```

1. `createCodexRemote({ … })` 里加一行。新界面里经典那套不自动打开，手动打开、托盘「打开手机遥控」也打不开，并说明到新界面的「手机遥控」里去开：

   ```ts
   newInterface: uiShell.activeUi === '1.0',
   ```

2. 托盘的「关掉手机遥控」两套都管：

   ```ts
   onRemoteControlOff: async () => {
     runtimeLog.log('info', 'codex-remote', 'remote.tray-off', '托盘里点了关掉手机遥控')
     await Promise.all([codexRemote.disableAllChannels(), sharedRemoteSystemLock.turnOff()])
   },
   ```

   那一行要看得见，`getSnapshot` 里改成：

   ```ts
   remoteControlOn: codexRemote.hasEnabledChannel() || sharedRemoteSystemLock.holder() === 'current',
   ```

3. 新的这套开了、关了，托盘跟着变。放在 `unsubscribeRemoteFeatureFollowers` 旁边，退出时跟它一起取消：

   ```ts
   const unsubscribeRemoteSystemLock = sharedRemoteSystemLock.subscribe(() => {
     refreshIdleInstall()
     applicationTray?.updateSnapshot()
   })
   ```

另外三处也一起改，条件都是加上 `sharedRemoteSystemLock.holder() === 'current'`：

- 托盘「不让电脑睡着」的原因：`remoteControl: codexRemoteKeepAwake.holding() || …`
- 闲时装更新：`remoteControlActive: () => codexRemote.idleInstallHold() === 'drops' || …`。人在外面时重启，遥控不一定连得回来。
- `refreshIdleInstall` 里那句「不用电脑时会自己装好」：开着时不说。

这几行在一份 `main.ts` 副本上过了类型检查，没有跑过真的软件。

## 3. 登记

```ts
// electron/bootstrap/ui-domains/registry.ts，“手机遥控（remoteControl）”下面
export { createRemoteControlRuntime as remoteControl } from './remote-control'
```

## 已经定下来的

- 退出软件：先跟手机道别、停下任务，最多等 1.5 秒。过了 10 秒软件还在，说明没退成，自己接回来并告诉手机。
- 在跑几个用 `activeWork` 报，名字是「手机遥控任务」。
- 每分钟最多几次，跟自动任务、邮件、机器人用同一个计数器（`resolveUnattendedParts`）。
- 手机上的「对话」只列手机上开过的。电脑上开的要有完整的文件夹位置才接得上，内部入口现在不给；给了以后填 `listComputerConversations` 就行。
- Windows 上连只读的命令也会来问，手机上会连着收到很多张。对话服务一次只放出来一条，答完一条才来下一条；每条一张卡片、各算各的 10 分钟，点过的只改卡片，不另外发字。
- 在经典界面绑的手机，进新界面以后要在电脑上点一次才打开，之后才跟着「打开星芒时自动打开」走。换绑过别人的也是。
