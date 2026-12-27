import type { ExampleDomainEvent, ExampleDomainService, ExampleItem } from '../../ui-bridge/domains/example.test-support'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { UiAccountTicket, UiDomainEnvironment, UiDomainRuntime } from './types'

// 示例领域在主进程这一半。真的领域照这个样子写，数据按站点和账号分开放：两个站的用户编号会撞上。
export type ExampleOwner = Pick<UiAccountLease, 'siteId' | 'userId'>

export interface ExampleStore {
  read(owner: ExampleOwner): Promise<readonly ExampleItem[]>
  add(owner: ExampleOwner, title: string): Promise<ExampleItem>
}

export function createExampleRuntime(environment: UiDomainEnvironment, store: ExampleStore): UiDomainRuntime<ExampleDomainService> {
  const listeners = new Set<(event: ExampleDomainEvent) => void>()
  let saving = 0
  let importing: { readonly stop: AbortController; readonly done: Promise<void> } | null = null

  async function refresh(): Promise<void> {
    const account = environment.captureAccount()
    if (!account) return
    const items = await store.read(account.lease)
    // 读的时候换了账号，这一份是上一个人的，丢掉。
    if (!account.isCurrent()) return
    for (const listener of listeners) listener({ type: 'items-changed', sessionRevision: account.lease.sessionRevision, items })
  }

  /** 做完了、可是正赶上换账号的那几份。花过钱的结果先留着，换完再看还是不是这个人的。 */
  const held: Array<{ readonly account: UiAccountTicket; readonly items: readonly ExampleItem[] }> = []

  function publish(account: UiAccountTicket, items: readonly ExampleItem[]): void {
    if (!account.isCurrent()) {
      held.push({ account, items })
      return
    }
    for (const listener of listeners) listener({ type: 'import-finished', sessionRevision: account.lease.sessionRevision, items })
  }

  async function runImport(account: UiAccountTicket, titles: readonly string[], signal: AbortSignal): Promise<void> {
    const added: ExampleItem[] = []
    for (const title of titles) {
      // 每写一条之前都问一次：叫停了、换了人，就停在这里。
      if (signal.aborted || !account.isCurrent()) break
      added.push(await store.add(account.lease, title))
    }
    if (added.length > 0) publish(account, added)
  }

  return {
    service: {
      async listItems() {
        const account = environment.captureAccount()
        if (!account) return { ok: false, error: { code: 'READ_FAILED', customerMessage: '暂时读不到内容', retryable: true } }
        return { ok: true, data: await store.read(account.lease) }
      },
      async addItem({ title }) {
        const account = environment.captureAccount()
        if (!account) return { ok: false, error: { code: 'WRITE_FAILED', customerMessage: '没有保存成功', retryable: false } }
        saving += 1
        try {
          return { ok: true, data: await store.add(account.lease, title) }
        } finally {
          saving -= 1
        }
      },
      async startImport({ titles }) {
        const account = environment.captureAccount()
        if (!account || importing) return { ok: true, data: { started: false } }
        const stop = new AbortController()
        const done = runImport(account, titles, stop.signal)
          .catch((error: unknown) => environment.runtimeLog.exception('main', 'example.import-failed', error))
          .finally(() => { importing = null })
        importing = { stop, done }
        return { ok: true, data: { started: true } }
      },
      async getHelpText() {
        return { ok: true, data: '示例说明' }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    async quiesce() {
      importing?.stop.abort()
      await importing?.done
    },
    transitionSettled() {
      // 没换成的接着交出去；真换了人的丢掉，绝不交给新登录的人。
      for (const { account, items } of held.splice(0)) if (account.isCurrent()) publish(account, items)
      void refresh()
    },
    online: () => { void refresh() },
    activeWork: () => [{ label: '示例保存', count: saving, mayCost: false }, { label: '示例导入', count: importing ? 1 : 0, mayCost: true }],
    dispose: () => listeners.clear(),
  }
}
