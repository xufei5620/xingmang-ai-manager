import type { ExtensionArt } from '../plugins/types'

/** 照着做要用到的技能或插件。 */
export interface InspirationNeed {
  id: string
  name: string
  art: ExtensionArt
  added: boolean
}

export interface InspirationItem {
  id: string
  title: string
  categoryIds: ReadonlyArray<string>
  /** 16:9 的小图。 */
  coverUrl: string
  /** 点开看的大图，高宽比不一定。没有就用小图。 */
  imageUrl?: string
  /** 大图的高除以宽，图还没读出来时先留好位置。 */
  imageRatio: number
  /** 方括号里的几个词能换成客户自己的。 */
  prompt: string
  needs: ReadonlyArray<InspirationNeed>
  favorite: boolean
}

export interface InspirationCategory {
  id: string
  label: string
}

export type InspirationState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; categories: ReadonlyArray<InspirationCategory>; items: ReadonlyArray<InspirationItem> }
