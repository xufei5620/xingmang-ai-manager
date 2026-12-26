import type { UiAccountLease, UiResult, UiUnsubscribe } from '../core/common'
import { defineUiDomain } from './define'
import { requireNonEmptyString, requirePlainObject } from '../validators'

// 用例和说明页共用的最小领域。只在测试里用，不进安装包，也不在总表里。
export interface ExampleItem {
  readonly id: string
  readonly title: string
}

export interface ExampleDomainEvent {
  readonly type: 'items-changed'
  readonly sessionRevision: number
  readonly items: readonly ExampleItem[]
}

export interface ExampleDomainService {
  listItems(): Promise<UiResult<readonly ExampleItem[], 'READ_FAILED'>>
  addItem(input: { readonly title: string }): Promise<UiResult<ExampleItem, 'WRITE_FAILED'>>
  getHelpText(): Promise<UiResult<string, 'READ_FAILED'>>
  subscribe(listener: (event: ExampleDomainEvent) => void): UiUnsubscribe
}

export const exampleDomain = defineUiDomain<ExampleDomainService>()({
  id: 'example',
  events: 'account',
  methods: {
    listItems: { log: 'quiet-success', input: 'none' },
    addItem: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['title'], '新增内容')
        return { title: requireNonEmptyString(input.title, '标题', 100) }
      },
    },
    getHelpText: { log: 'normal', login: 'optional', input: 'none' },
  },
})

export function exampleLease(userId = 7, sessionRevision = 1): UiAccountLease {
  return { siteId: 'xm', userId, sessionRevision }
}
