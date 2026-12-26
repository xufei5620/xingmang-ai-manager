# 19 · 自动任务怎么接到主程序

自动任务照 [17](17-add-a-domain.md) 登记好了，还差公用文件里的几行。没接第 1 到 3 步之前，侧栏没有“自动任务”，也不发任何请求。

要先有的：首页的对话服务（`createNativeChatService`）和它的内部入口（`electron/native-chat/internal/hosted-chats.ts`）。

## 1. `electron/bootstrap/ui-domains/types.ts`

```ts
import type { HostedChats } from '../../native-chat/internal/types'
```

`UiDomainHostParts` 里加：

```ts
  /** 对话服务的内部入口。每次用的时候现取，没有对话服务时是 null。 */
  readonly hostedChats: () => HostedChats | null
```

## 2. `electron/bootstrap/ui-domains/host.ts`

`environment` 里加一行，`host.test.ts` 的夹具补 `hostedChats: () => null`：

```ts
    hostedChats: options.hostedChats,
```

## 3. `electron/main.ts`

把给 `createNativeChatService` 的那份参数存成 `nativeChatOptions`，两处用同一份，然后：

```ts
import { createHostedChats } from './native-chat/internal/hosted-chats'
```

```ts
    const hostedChats = nativeChat ? createHostedChats(nativeChatOptions, nativeChat) : null
```

`domains: { … }` 里加：

```ts
        hostedChats: () => hostedChats,
```

内部入口自己还管着一份首页不显示的对话，下面几处要跟首页的一起叫，写在 `electron/bootstrap/ui-chat.ts` 的 `createUiChatHost` 里最省事。多给它一个 `hostedChats: HostedChats` 参数，再改成：

```ts
  function refreshTools(): void {
    void Promise.all([service.toolsChanged(), hostedChats.toolsChanged()]).catch(onError)
  }
```

```ts
    // 这个数已经把首页的算在里面，不要再加一次。
    getActiveTurnCount: () => hostedChats.getActiveTurnCount(),
    async quiesce() { await Promise.all([service.quiesce(), hostedChats.quiesce()]) },
    // 首页的先放开：内部入口随后会通知各处重新读一遍。
    async accountSwitched() {
      await service.accountSwitched()
      await hostedChats.accountSwitched()
    },
    async dispose() {
      for (const unsubscribe of unsubscribes) unsubscribe()
      await hostedChats.dispose()
      await service.dispose()
    },
```

## 4. 开机启动

公用环境里有 `readLaunchAtLogin` 和 `writeLaunchAtLogin` 就自己接上，不用再写。没有的时候，页面上不出现那一行。

## 5. `xingmang/panels/host/HostApp.tsx`

`activePage.render({ … })` 里加一行，点某一次运行就直接打开那个对话：

```tsx
          openConversation,
```

`xingmang/panels/host/pages/define.ts` 里的 `openConversation?` 已经加好。没传的时候，点了先去历史对话。

侧栏的数字（`counts`）现在没有人传。主进程已经给了 `attentionCount`（有几个在等客户），要给各页留一个报数字的口子才能显示。

## 接好以后核对

- 没登录、没有任务时，打开软件一分钟，对话请求是 0 次。
- 建一个两分钟以后的任务，到点只多一个对话，花费记录里只有一次。
- 任务在跑时退出软件，会先问一句；再打开，那一次写着“已停止”或“结果未确认”，不自己重发。
- 停用、删除以后重新打开，仍是停用、删除。
