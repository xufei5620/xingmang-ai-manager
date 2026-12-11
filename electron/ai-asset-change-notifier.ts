import { ipcEventChannels, type AiAssetChangeMediaType, type AiAssetChangeReason, type AiAssetsChangedEvent } from './ipc-contract'

const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const VALID_MEDIA_TYPES = new Set<AiAssetChangeMediaType>(['image', 'video', 'audio', 'all'])
const VALID_REASONS = new Set<AiAssetChangeReason>(['created', 'imported', 'deleted', 'restored', 'purged', 'updated'])

export interface AiAssetChangeWebContents {
  isDestroyed(): boolean
  send(channel: string, payload: AiAssetsChangedEvent): void
}

export interface AiAssetChangeWindowTarget {
  isDestroyed(): boolean
  webContents: AiAssetChangeWebContents
}

export type AiAssetChangeTarget = AiAssetChangeWindowTarget | AiAssetChangeWebContents

export interface AiAssetChangeNotifierOptions {
  /** 需要接收通知的目标窗口或 WebContents；每次通知现取，已销毁的静默跳过。 */
  targets: () => Iterable<AiAssetChangeTarget | null | undefined>
  /** 默认走契约中的 `ipcEventChannels.onAiAssetsChanged`（`ai-assets:changed`）。 */
  channel?: string
  onSendError?: (error: unknown) => void
}

export interface AiAssetChangeNotifier {
  /** 广播脱敏后的资产变更事件，返回实际送达的窗口数量；窗口销毁或发送异常静默跳过不抛错。 */
  notify(event: AiAssetsChangedEvent): number
}

/**
 * 脱敏资产变更载荷（I13）：只保留受控枚举与合法 43 位素材编号，剥离任何额外字段、路径或凭据；
 * 非法结构或未知枚举返回 null，调用方绝不广播。
 */
export function sanitizeAiAssetsChangedEvent(input: unknown): AiAssetsChangedEvent | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  const mediaType = record.mediaType
  const reason = record.reason
  if (typeof mediaType !== 'string' || !VALID_MEDIA_TYPES.has(mediaType as AiAssetChangeMediaType)) return null
  if (typeof reason !== 'string' || !VALID_REASONS.has(reason as AiAssetChangeReason)) return null
  const assetId = typeof record.assetId === 'string' && ASSET_ID_PATTERN.test(record.assetId)
    ? record.assetId
    : undefined
  return assetId
    ? { mediaType: mediaType as AiAssetChangeMediaType, reason: reason as AiAssetChangeReason, assetId }
    : { mediaType: mediaType as AiAssetChangeMediaType, reason: reason as AiAssetChangeReason }
}

function resolveLiveWebContents(target: AiAssetChangeTarget | null | undefined): AiAssetChangeWebContents | null {
  if (!target) return null
  if ('webContents' in target) {
    if (target.isDestroyed()) return null
    return target.webContents.isDestroyed() ? null : target.webContents
  }
  return target.isDestroyed() ? null : target
}

export function createAiAssetChangeNotifier(options: AiAssetChangeNotifierOptions): AiAssetChangeNotifier {
  const channel = options.channel ?? ipcEventChannels.onAiAssetsChanged

  function notify(event: AiAssetsChangedEvent): number {
    const payload = sanitizeAiAssetsChangedEvent(event)
    if (!payload) return 0
    const sentTo = new Set<AiAssetChangeWebContents>()
    let delivered = 0
    for (const target of options.targets()) {
      const contents = resolveLiveWebContents(target)
      if (!contents || sentTo.has(contents)) continue
      sentTo.add(contents)
      try {
        contents.send(channel, payload)
        delivered += 1
      } catch (error) {
        options.onSendError?.(error)
      }
    }
    return delivered
  }

  return { notify }
}
