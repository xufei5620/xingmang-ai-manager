import path from 'node:path'
import type { AiAssetStore } from '../ai-asset-store'
import { CHAT_ATTACHMENT_LIMITS } from '../ai-chat-attachments'
import {
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NativeChatAdapterError,
  type ChatMessageAttachmentInput,
} from './types'

export type NativeChatSupportedImageMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'

export type ResolvedNativeChatAttachment =
  | {
      readonly kind: 'image'
      readonly mimeType: NativeChatSupportedImageMime
      readonly localPath?: string
      readonly dataUrl?: string
      readonly bytes?: Buffer
    }
  | {
      readonly kind: 'text'
      readonly text: string
    }
  | {
      readonly kind: 'file'
      readonly mimeType?: string
      readonly text?: string
      readonly bytes?: Buffer
      readonly localPath?: string
    }

export type NativeChatAttachmentResolver = (
  attachment: ChatMessageAttachmentInput,
) => Promise<ResolvedNativeChatAttachment | null> | ResolvedNativeChatAttachment | null

const TRUSTED_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i

export function validateTrustedAttachmentLocalPath(localPath: unknown): string | null {
  if (typeof localPath !== 'string') return null
  const trimmed = localPath.trim()
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return null
  }
  return trimmed
}

export function validateTrustedImageDataUrl(dataUrl: unknown): string | null {
  if (typeof dataUrl !== 'string') return null
  const trimmed = dataUrl.trim()
  if (!TRUSTED_IMAGE_DATA_URL_RE.test(trimmed)) {
    return null
  }
  return trimmed
}

export function isSupportedNativeChatImageMime(mimeType: unknown): mimeType is NativeChatSupportedImageMime {
  return (
    mimeType === 'image/png'
    || mimeType === 'image/jpeg'
    || mimeType === 'image/webp'
    || mimeType === 'image/gif'
  )
}

export interface AiAssetStoreAttachmentResolverOptions {
  readonly store: Pick<AiAssetStore, 'readOwned' | 'resolveOwnedFilePath'>
  readonly getUserId: () => number | null
  readonly maxImageBytes?: number
}

/** 从主进程受管附件存储按 attachmentId 安全读取当前账号拥有的附件，绝不信任渲染层路径。 */
export function createAiAssetStoreAttachmentResolver(
  options: AiAssetStoreAttachmentResolverOptions,
): NativeChatAttachmentResolver {
  const maxImageBytes = options.maxImageBytes ?? CHAT_ATTACHMENT_LIMITS.storedBytes
  return async (attachment: ChatMessageAttachmentInput): Promise<ResolvedNativeChatAttachment | null> => {
    if (attachment.kind !== 'image') {
      return null
    }
    const userId = options.getUserId()
    if (userId === null || !Number.isSafeInteger(userId) || userId <= 0) {
      throw new NativeChatAdapterError('UNAUTHENTICATED', NATIVE_CHAT_CUSTOMER_MESSAGES.UNAUTHENTICATED, {
        retryable: false,
        actionHint: 'sign-in',
      })
    }
    try {
      const owned = await options.store.readOwned(userId, attachment.attachmentId)
      if (owned.bytes.byteLength > maxImageBytes) {
        throw new NativeChatAdapterError(
          'ATTACHMENT_LIMIT_EXCEEDED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED,
          { retryable: false },
        )
      }
      const localPath = await options.store.resolveOwnedFilePath(userId, attachment.attachmentId)
      return {
        kind: 'image',
        mimeType: owned.asset.mimeType,
        localPath,
        bytes: owned.bytes,
      }
    } catch (error) {
      if (error instanceof NativeChatAdapterError) throw error
      return null
    }
  }
}
