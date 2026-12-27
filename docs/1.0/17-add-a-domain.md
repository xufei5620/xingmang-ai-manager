# 17 · 怎么接一个新领域

把一块功能接到 1.0 界面，照这一页做。每个领域各写各的文件，公用的地方只加一行，十几条线程可以同时做。账号、充值、对话、窗口四个最早的领域不走这里，整个界面打不开时的兜底页（`recovery`）也不走：各领域没建起来，正是要靠它的时候。

下面拿“邮件”（`mail`）举例。能跑的最小例子在 `electron/ui-bridge/domains/example.test-support.ts` 和 `electron/bootstrap/ui-domains/example.test-support.ts`。

## 一共六处

| 顺序 | 文件 | 做什么 |
| --- | --- | --- |
| 1 | `xingmang/core/mail-contract.ts`（新建） | 写接口 |
| 2 | `electron/ui-bridge/domains/mail.ts`（新建） | 写每个方法的日志策略和入参核对 |
| 3 | `electron/ui-bridge/domains/registry.ts`（加一行） | 登记领域 |
| 4 | `electron/ui-bridge/preload.ts` 的 `uiDomainMethods`（加一行） | 登记方法名 |
| 5 | `electron/bootstrap/ui-domains/mail.ts`（新建）和同目录 `registry.ts`（加一行） | 建服务 |
| 6 | `xingmang/panels/host/pages/MailPage.tsx`（新建）和同目录 `registry.ts`（加一行） | 接页面 |

三张总表和 `preload.ts` 里每个领域都留好了一条注释，**加在自己那条下面，别人的行不动、不重排**，合并时就不会冲突。没有自己那条的，在最后面加一条。

`main.ts`、`ui-services.ts`、`ui-bridge/contract.ts`、`policy.ts`、`validators.ts`、`register.ts`、`HostApp.tsx` 都不用改。`xingmang/core/index.ts`、`capability-matrix.ts` 的 `UI_DOMAIN_CAPABILITY_MATRIX` 和 12 号文档第 10 节各加一行，漏了 `electron/ui-bridge/core-matrix.test.ts` 会红。

## 1. 写接口

```ts
export interface MailDomainService {
  getSettings(): Promise<UiResult<MailSettings, MailErrorCode>>
  updateSettings(input: UpdateMailSettingsInput): Promise<UiResult<MailSettings, MailErrorCode>>
  subscribe(listener: (event: MailDomainEvent) => void): UiUnsubscribe
}
```

- 方法不带参数，或者只收一个对象。不要再套一层（没有 `mail.settings.get`）。
- 不用写 `lease`，换账号由公用部分管。
- 必须有 `subscribe`。跟账号有关的事件都要带 `sessionRevision`。
- 四种错误码由公用部分统一给，不用写进 `MailErrorCode`：`INVALID_INPUT`、`ACCOUNT_SWITCHED`、`UNAUTHENTICATED`、`UNAVAILABLE`。
- 密钥、密码、完整的本地路径不出现在返回内容和事件里。文件用编号。
- 方法很快就回。安装、下载、跑 AI 这类要做很久的，方法只登记，马上回“开始了”，进度走事件，`quiesce` 里要能停。默认要登录的方法没回来之前，换账号、退出登录都得等它。写法照示例领域的 `startImport`。

写完抄一份给主进程，忘了跑用例会红：

```bash
node scripts/sync-ui-contracts.cjs
```

## 2. 写日志策略和入参核对

```ts
import type { MailDomainService } from '../core/mail-contract'
import { requireBoolean, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

export const mailDomain = defineUiDomain<MailDomainService>()({
  id: 'mail',
  events: 'account',
  methods: {
    getSettings: { log: 'quiet-success', input: 'none' },
    updateSettings: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['enabled'], '邮件设置')
        return { enabled: requireBoolean(input.enabled, '邮件开关') }
      },
    },
  },
})
```

- `log` 必须写。`normal` 都记；`quiet-success` 只记失败，给经常读的用；`secret` 给入参带正文、密码、个人信息的用，失败也只记错误码。
- `input` 逐个字段核对，把核对过的重新拼成一个对象返回，不要原样返回 `value`。`requirePlainObject` 会拒绝多出来的字段。
- 默认要登录才能用。没登录也能用、跟账号没关系的方法加 `login: 'optional'`，这种方法里不要碰账号的东西。
- `events` 写 `account`；跟账号没关系的（比如软件更新进度）写 `device`。

## 3、4. 登记

```ts
// electron/ui-bridge/domains/registry.ts，“邮件（mail）”下面
export { mailDomain as mail } from './mail'

// electron/ui-bridge/preload.ts 的 uiDomainMethods，“邮件（mail）”下面
mail: ['getSettings', 'updateSettings'],
```

`preload.ts` 不能引本地文件（AGENTS.md I7），所以方法名要再写一遍。少一条、多一条用例都会红。

## 5. 建服务

```ts
export function createMailRuntime(environment: UiDomainEnvironment): UiDomainRuntime<MailDomainService> | null {
  return { service: { … }, quiesce() { … }, activeWork: () => [{ label: '邮件', count: sending, mayCost: true }] }
}
```

```ts
// electron/bootstrap/ui-domains/registry.ts，“邮件（mail）”下面
export { createMailRuntime as mail } from './mail'
```

- **没接通之前不要登记这一行。** 没登记就不建服务，界面上也没有入口，不会让客户点了才看到“暂时用不了”。这台电脑用不了的、说好了先不开放的，返回 `null`，效果一样。
- **建的时候抛错不等于没有入口。** 抛错的算“没起来”：入口留在原处，点进去写“某某暂时打不开，请重新打开星芒，还不行请联系客服”，不用自己写。所以故意不开放的只能返回 `null`，不能靠抛错。
- 要用的东西都从 `environment` 拿，有哪些看 `types.ts`。设置、更新、备份、诊断、剪贴板这些经典界面已经在用的，在 `environment.hostOptions` 里；它只在主进程里用，不要整个交给界面。不够用先找主线程，不要自己去改 `main.ts`。
- 建的时候不要联网、不要读大文件，等 `accountSessionReady` 或者第一次用到再做。
- 除了 `service` 都是可选的：`quiesce`、`accountChanged`、`transitionSettled`、`online`、`toolNoticed`、`resumed`、`rendererReleased`、`activeWork`、`prepareToQuit`、`quitAborted`、`dispose`，各自什么时候叫写在 `types.ts` 里。
- 退出分两步：`prepareToQuit` 只停下，`dispose` 才关死。点「重启并安装」没装成时软件还开着，会叫 `quitAborted`。所以 `prepareToQuit` 里不要清订阅、不要设关了就回不来的标记；`quitAborted` 之前不发请求，也不跟着账号变化重新打开；叫到了再按现在登录的是谁接着干活，被停下的不自动再发。
- `activeWork` 只报真在做的，`mayCost` 必须写：停下来钱可能已经扣了的写 `true`，下载、整理文件这类写 `false`。客户退出、重启更新时会看到“自动任务还有 2 项未完成”，电脑闲着时也不会自己重启。
- 要在后台替客户跟 AI 对话的（分工、群聊、自动任务、遥控），从 `environment.hostedChats()` 拿自己那一个 `port`，不要用 `nativeChat`。它跟首页的对话一起停、一起换账号，领域里不用叫；在跑几个要用 `activeWork` 报，首页只数客户自己发的。
- 要弹桌面通知的：窗口就在眼前时不用弹的（做完了、在等他确认）用 `environment.notifyWhenAway`，不管在不在眼前都要告诉他的（到期提醒）用 `environment.notifyCustomer`。`kind` 照实写，客户在设置里关了那一类就不弹。通知里不写客户的内容和 AI 写的话。已经接了消息中心的 Bot、分工、群聊由消息中心替它们弹，不要再弹一遍。
- 在应用中心有卡片的领域再写一个 `appActivity`：在做的、等客户点头的、出了什么错。从内存里拿，马上就回，只报当前账号的。没写的，卡片上什么都不标。

- 结果、等客户处理的要出现在消息中心的，再写一个 `messages`：`read` 给出当前账号的，`subscribe` 在有变化时叫一声。怎么变成一条消息写在 `electron/message-center/source-messages.ts`，并把领域编号加进 `MessageSource` 和 `host.ts` 的 `messageSources`（漏了编译不过）。同一件事有了新进展要换一个 `key`，才会重新算未读。说不出是什么时候的，`at` 给 `null`，由消息中心记第一次看见它的时间。等客户处理的，`key` 里要带这一次停下来的编号（提问编号这类），不能只写停在哪一步，不然第二次停下来铃铛不亮。

### 换账号

公用部分已经做了：

- 每次请求都带着界面当时显示的是哪一次登录。主进程先比对，不是当前这一次就回 `ACCOUNT_SWITCHED`，领域的代码一行都不跑。
- 请求做到一半换了账号，结果丢掉，也回 `ACCOUNT_SWITCHED`。
- 旧账号晚到的事件丢掉。

领域自己要做的是**后台的活**，公用部分看不见它们。开始时记下是哪个账号，每次写东西、发事件之前再问一句：

```ts
const account = environment.captureAccount()
if (!account) return
const result = await doWork(account.lease)
if (!account.isCurrent()) return
```

换账号时 `quiesce` 先叫，最多等 10 秒，过了就不等。从那一刻起，之前记下的 `isCurrent()` 都是 `false`。没换成（比如密码输错）、同一个人重新登录的，做完会恢复成 `true`；退出过、换过别人的，就算又换回来也不恢复。新账号的活放在 `transitionSettled` 里开始。

正在换的那几秒 `isCurrent()` 一律是 `false`，哪怕最后没换成。花过钱的结果这时候做完，不要直接扔：先留着，等 `transitionSettled` 再问一次，还是他就交出去，换了人才丢。写法照示例领域的 `held`。

发事件时现取 `account.lease.sessionRevision`，不要提前存下来：同一个人重新登录以后代次会变，用旧的发，界面收不到。

本地数据按站点和账号分开放，读写照 AGENTS.md 的 I8、I9。

## 6. 接页面

```tsx
import type { MailDomainService } from '../../../core/mail-contract'
import type { UiDomainApi } from '../bridge'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly mail: UiDomainApi<MailDomainService> }
}

function MailHostPage({ domains }: HostPageProps<'mail'>) {
  useEffect(() => {
    let current = true
    void domains.mail.getSettings().then((result) => { if (current && result.ok) setSettings(result.data) })
    const unsubscribe = domains.mail.subscribe(…)
    return () => { current = false; unsubscribe() }
  }, [domains])
  …
}

export const mailPage = defineHostPage({
  id: 'mail',
  requires: ['mail'],
  entry: { label: '每日邮件', icon: 'mail' },
  Page: MailHostPage,
})
```

```ts
// xingmang/panels/host/pages/registry.ts，“邮件（mail）”下面
export { mailPage } from './MailPage'
```

- 画面用 `xingmang/panels/pages/` 里现成的，这里只管把数据接上。
- 只用传进来的 `domains`，不要自己去 `window.xingmangUi` 拿。传进来的这份绑着这一次登录，换了账号，旧页面手里那份再发请求也落不到新账号上。
- `useEffect` 的依赖写上 `domains`。同一个人续期时它会换成新的一份，页面不重来；换了人整页重来。
- `requires` 里有一个没接通，入口就不显示；出错没起来的入口还在，点进去是统一的那张说明。入口在别处的（充值、消息、AI 智能体）不写 `entry`。
- 一个页面用几个领域，都写进 `requires`。两个页面用同一个领域，`declare module` 只写一次。

## 自查

```bash
npx vitest run electron/ui-bridge electron/bootstrap/ui-domains xingmang/panels/host
npm run typecheck
```

自己的领域至少要有这几条用例：每个方法多一个字段、少一个字段都被拒；后台的活做到一半换了账号，结果不写、事件不发；`dispose` 以后没有留下定时器和监听。写法照 `electron/bootstrap/ui-domains/host.test.ts`。
