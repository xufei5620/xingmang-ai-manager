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
  /** offline: the disk with the media folder is not connected. Nothing is known about the file itself. */
  readonly state: 'ready' | 'missing' | 'damaged' | 'offline'
  readonly preview: string
  /** 仅主进程排列表用。没有日期的旧记录保持原索引顺序。 */
  readonly recordedAt?: number
}

// Names like "春节/元宵安排" are ordinary text. Only a location on this computer, an address or markup
// makes a line unfit for a list, where it would be shown without the customer having opened anything.
const locationOrMarkup = new RegExp([
  /[a-z]:[\\/]|\\\\/, // C:\, \\server
  /(?:^|[\s"'`(（「『【:：,，;；=])(?:~|\.{1,2})?[\\/](?=[^\s\\/])/, // /home/me, ~/me, ../me
  /[\\/](?:Users|home|Volumes|private|tmp|var|etc|opt|mnt|root|Applications|Library|System)(?=[\\/])/,
  /<[/!?a-z]|&(?:lt|gt|#\d+|#x[0-9a-f]+);/,
  /(?:file|data|blob|javascript|https?|xingmang-asset):/,
  /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/,
].map(({ source }) => source).join('|'), 'iu')

/** Callers collapse whitespace first, so a line break is not mistaken for a control character. */
export function embedsLocationOrMarkup(line: string): boolean {
  return locationOrMarkup.test(line)
}
