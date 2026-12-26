import type { UiAccountLease, UiResult, UiUnsubscribe } from '../core/common'
import { defineUiDomain } from './define'
import { requireBoundedStringArray, requireNonEmptyString, requirePlainObject } from '../validators'

// 用例和说明页共用的最小领域。只在测试里用，不进安装包，也不在总表里。
export interface ExampleItem {
  readonly id: string
  readonly title: string
}

export interface ExampleDomainEvent {
  /** items-changed 带整张列表，页面照着换；import-finished 只带这次导入的几条。 */
  readonly type: 'items-changed' | 'import-finished'
  readonly sessionRevision: number
  readonly items: readonly ExampleItem[]
}

export interface ExampleDomainService {
  listItems(): Promise<UiResult<readonly ExampleItem[], 'READ_FAILED'>>
  addItem(input: { readonly title: string }): Promise<UiResult<ExampleItem, 'WRITE_FAILED'>>
  /** 要做很久的：登记好马上回，进度走事件。 */
  startImport(input: { readonly titles: readonly string[] }): Promise<UiResult<{ readonly started: boolean }, 'WRITE_FAILED'>>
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
    startImport: {
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['titles'], '导入内容')
        return { titles: requireBoundedStringArray(input.titles, '标题', 50, (item) => requireNonEmptyString(item, '标题', 100)) }
      },
    },
    getHelpText: { log: 'normal', login: 'optional', input: 'none' },
  },
})

export function exampleLease(userId = 7, sessionRevision = 1): UiAccountLease {
  return { siteId: 'xm', userId, sessionRevision }
}
