import type { ExampleDomainEvent, ExampleDomainService, ExampleItem } from '../../ui-bridge/domains/example.test-support'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

// 示例领域在主进程这一半。真的领域照这个样子写，数据按账号分开放。
export interface ExampleStore {
  read(userId: number): Promise<readonly ExampleItem[]>
  add(userId: number, title: string): Promise<ExampleItem>
}

export function createExampleRuntime(environment: UiDomainEnvironment, store: ExampleStore): UiDomainRuntime<ExampleDomainService> {
  const listeners = new Set<(event: ExampleDomainEvent) => void>()
  let saving = 0

  async function refresh(): Promise<void> {
    const account = environment.captureAccount()
    if (!account) return
    const items = await store.read(account.lease.userId)
    // 读的时候换了账号，这一份是上一个人的，丢掉。
    if (!account.isCurrent()) return
    for (const listener of listeners) listener({ type: 'items-changed', sessionRevision: account.lease.sessionRevision, items })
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
      async getHelpText() {
        return { ok: true, data: '示例说明' }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    transitionSettled: () => { void refresh() },
    online: () => { void refresh() },
    activeWork: () => [{ label: '示例保存', count: saving }],
    dispose: () => listeners.clear(),
  }
}
