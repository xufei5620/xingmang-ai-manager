import type { ExampleDomainEvent, ExampleDomainService, ExampleItem } from '../../ui-bridge/domains/example.test-support'
import type { UiAccountTicket, UiDomainEnvironment, UiDomainRuntime } from './types'

// 示例领域在主进程这一半。真的领域照这个样子写，数据按账号分开放。
export interface ExampleStore {
  read(userId: number): Promise<readonly ExampleItem[]>
  add(userId: number, title: string): Promise<ExampleItem>
}

export function createExampleRuntime(environment: UiDomainEnvironment, store: ExampleStore): UiDomainRuntime<ExampleDomainService> {
  const listeners = new Set<(event: ExampleDomainEvent) => void>()
  let saving = 0
  let importing: { readonly stop: AbortController; readonly done: Promise<void> } | null = null

  async function refresh(): Promise<void> {
    const account = environment.captureAccount()
    if (!account) return
    const items = await store.read(account.lease.userId)
    // 读的时候换了账号，这一份是上一个人的，丢掉。
    if (!account.isCurrent()) return
    for (const listener of listeners) listener({ type: 'items-changed', sessionRevision: account.lease.sessionRevision, items })
  }

  async function runImport(account: UiAccountTicket, titles: readonly string[], signal: AbortSignal): Promise<void> {
    for (const title of titles) {
      // 每写一条之前都问一次：叫停了、换了人，就停在这里。
      if (signal.aborted || !account.isCurrent()) return
      await store.add(account.lease.userId, title)
    }
    await refresh()
  }

  return {
    service: {
      async listItems() {
        const account = environment.captureAccount()
        if (!account) return { ok: false, error: { code: 'READ_FAILED', customerMessage: '暂时读不到内容', retryable: true } }
        return { ok: true, data: await store.read(account.lease.userId) }
      },
      async addItem({ title }) {
        const account = environment.captureAccount()
        if (!account) return { ok: false, error: { code: 'WRITE_FAILED', customerMessage: '没有保存成功', retryable: false } }
        saving += 1
        try {
          return { ok: true, data: await store.add(account.lease.userId, title) }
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
    transitionSettled: () => { void refresh() },
    online: () => { void refresh() },
    activeWork: () => [{ label: '示例保存', count: saving }, { label: '示例导入', count: importing ? 1 : 0 }],
    dispose: () => listeners.clear(),
  }
}
