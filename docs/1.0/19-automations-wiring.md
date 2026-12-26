# 19 · 自动任务怎么接到主程序

自动任务的主进程和画面都写好了，照 [17](17-add-a-domain.md) 登记，只差主进程领域表里的一行。没加这一行，侧栏没有“自动任务”，也不发任何请求。

## 1. 等对话服务的内部入口

自动任务从 `environment.hostedChats()` 拿自己那一个 `port('automation')`。这个入口由对话服务那边接到主程序，自动任务不用改 `main.ts`、`host.ts`、`types.ts` 和 `ui-chat.ts`：

- `UiDomainHostParts` 里的 `hostedChats: () => HostedChats | null`，每次用的时候现取，没有对话服务时是 null。
- 停、换账号、退出由 `ui-chat.ts` 跟首页的对话一起叫。换账号时首页那一半的 Promise 也由它传进去，领域里不用再叫一次。
- 首页的“在跑几个”只算客户自己发的。自动任务在跑几个，用自己的 `activeWork` 报（`mayCost: true`），退出软件前会先问一句。

## 2. 登记

内部入口在的分支合进来以后，`electron/bootstrap/ui-domains/registry.ts` 里自动任务那条注释下面加一行：

```ts
export { createAutomationsRuntime as automations } from './automations'
```

同时收掉两处多余的：

- `electron/bootstrap/ui-domains/automations.ts` 里的 `AutomationHostExtras.hostedChats` 和开头那句“没有就回 null”，公用环境里已经一定有了；用例里对应的那一句断言也删掉。
- `automations.test.ts` 的 `createHostParts` 补上公用环境新加的几样（`nativeChat`、`hostedChats`、`launch`）。

自动任务的分支里带着对话服务的旧版本（写的时候要用它的类型和假对话）。合 `v1-orca` 时，`electron/native-chat/` 一律以 `v1-orca` 的为准。

60 秒 12 次的计数器用 `resolveUnattendedParts(environment)` 那一份，跟 Bot、邮件加在一起算，不要另建。

## 3. 开机启动

公用环境里有 `readLaunchAtLogin` 和 `writeLaunchAtLogin` 就自己接上，不用再写。没有的时候，页面上不出现那一行。

## 4. `xingmang/panels/host/HostApp.tsx`

`activePage.render({ … })` 里加一行，点某一次运行就直接打开那个对话：

```tsx
          openConversation,
```

`xingmang/panels/host/pages/define.ts` 里的 `openConversation?` 已经加好。没传的时候，点了先去历史对话。

侧栏的数字（`counts`）现在没有人传。主进程已经给了 `attentionCount`（有几次在等客户，一次里连着问几项只算一次），要给各页留一个报数字的口子才能显示。

## 停下来等客户确认

自动任务固定用 `ask-every-write`：写文件、运行会改东西的命令都先停下来等客户。只读的命令，Codex 在 Linux 和 macOS 上直接运行，在 Windows 上也要问。所以在 Windows 上交给 Codex 的任务，只要用到命令（读文件也是）就会停下来等确认，没人在时做不完。

- 一次停下记作“待确认”，只能在对话里看过内容再同意；执行记录里只能拒绝或进去查看。
- 等的时候不算那 1 小时，位置和文件夹让给别的任务；到了下一个时间点还没处理，那一次记“未运行，上次待处理”。
- 第一项马上发通知。客户处理完一项，接着又来一项的，过半分钟还没处理再发。

## 接好以后核对

- 没登录、没有任务时，打开软件一分钟，对话请求是 0 次。
- 建一个两分钟以后的任务，到点只多一个对话，花费记录里只有一次。
- 任务在跑时退出软件，会先问一句；再打开，那一次写着“已停止”或“结果未确认”，不自己重发。
- 停用、删除以后重新打开，仍是停用、删除。
- 任务文件坏了时，页面上有说明和「重新开始」，不点就不动原来的文件。
