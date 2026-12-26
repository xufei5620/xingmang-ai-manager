// 不要改这里。这一份抄自 xingmang/core/inspiration-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

// 灵感广场的数据接口。现在还没有真内容，领域没有登记，左侧栏也就没有入口；
// 有了内容以后在 electron/bootstrap/ui-domains/ 里建服务，一件都没有时工厂回 null。

export interface InspirationEntry {
  readonly id: string
  readonly title: string
  readonly categoryIds: readonly string[]
  /** 16:9 的小图。只能是随包的图，或者主程序核对过再交出来的地址。 */
  readonly coverUrl: string
  readonly imageUrl?: string
  /** 大图的高除以宽。 */
  readonly imageRatio: number
  /** 方括号里的几个词能换成客户自己的。 */
  readonly prompt: string
  /** 要用到的插件或技能，是推荐清单里的编号（skills-contract.ts 的 catalogId）。 */
  readonly needsCatalogIds: readonly string[]
  readonly favorite: boolean
}

export interface InspirationOverview {
  readonly categories: readonly { readonly id: string; readonly label: string }[]
  readonly entries: readonly InspirationEntry[]
}

export type InspirationErrorCode = 'NOT_FOUND' | 'FAILED'

export interface InspirationDomainEvent {
  readonly type: 'changed'
  readonly sessionRevision: number
}

export interface InspirationDomainService {
  getOverview(): Promise<UiResult<InspirationOverview, InspirationErrorCode>>
  setFavorite(input: { readonly entryId: string; readonly favorite: boolean }): Promise<UiResult<{ readonly favorite: boolean }, InspirationErrorCode>>
  subscribe(listener: (event: InspirationDomainEvent) => void): UiUnsubscribe
}
