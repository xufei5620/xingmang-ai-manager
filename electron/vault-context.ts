import type { ActiveIdentity } from './active-identity'

/** Main-process scope. The legacy output path is already partitioned by realm. */
export interface VaultContext {
  readonly identity: ActiveIdentity
  readonly userData: string
  readonly legacyOutputRoot: string
  readonly legacyOutputRoots?: readonly string[]
  assertCurrent(): void
}

/** A text-only projection. Never use display text or IDs supplied by a window as paths. */
export interface VaultEntry {
  readonly kind: 'conversation' | 'studio' | 'canvas' | 'image' | 'video' | 'task'
  readonly id: string
  readonly title: string
  readonly state: 'ready' | 'missing' | 'damaged'
  readonly preview: string
  /** 仅主进程排列表用。没有日期的旧记录保持原索引顺序。 */
  readonly recordedAt?: number
}
