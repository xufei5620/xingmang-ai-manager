import path from 'node:path'
import {
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  type NativeChatResult,
} from '../types'
import { redactChatContentText } from '../events'
import { createClaudeHistorySource, type ClaudeHistoryOptions } from './claude'
import { createCodexHistorySource, type CodexHistoryOptions } from './codex'
import { createDeepSeekHistorySource, type DeepSeekHistoryOptions } from './deepseek'
import { historyReadFailed } from './history-files'
import {
  NATIVE_CHAT_HISTORY_PROVIDER_IDS,
  type HistoryMessageRecord,
  type NativeChatHistoryPage,
  type NativeChatHistoryProviderId,
  type NativeChatHistoryReadInput,
  type NativeChatHistoryReader,
  type NativeChatHistorySource,
  type NativeChatHistoryTranscript,
} from './types'

export type { ClaudeHistoryOptions } from './claude'
export type { CodexHistoryOptions } from './codex'
export type { DeepSeekHistoryOptions } from './deepseek'
export type {
  HistoryActivityRecord,
  HistoryMessageRecord,
  HistoryTurnFileChanges,
  NativeChatHistoryPage,
  NativeChatHistoryProviderId,
  NativeChatHistoryReadInput,
  NativeChatHistoryReader,
} from './types'

const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 200

export interface NativeChatHistoryReaderOptions {
  readonly codex?: CodexHistoryOptions
  readonly claude?: ClaudeHistoryOptions
  readonly deepseek?: DeepSeekHistoryOptions
  /** 只写原因代号，不带路径、编号和对话内容。 */
  readonly log?: (event: string, detail: { readonly providerId: string; readonly reason: string }) => void
}

function invalidInput(reason: string): NativeChatAdapterError {
  return new NativeChatAdapterError('INVALID_INPUT', reason, {
    customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.INVALID_INPUT,
    retryable: false,
  })
}

function isHistoryProviderId(value: string): value is NativeChatHistoryProviderId {
  return (NATIVE_CHAT_HISTORY_PROVIDER_IDS as readonly string[]).includes(value)
}

function cutPage(transcript: NativeChatHistoryTranscript, beforeMessageId: string | undefined, limit: number): NativeChatHistoryPage {
  const { messages, earlierOmitted, ...rest } = transcript
  const end = beforeMessageId === undefined
    ? messages.length
    : messages.findIndex((message) => message.messageId === beforeMessageId)
  if (end < 0) throw invalidInput('history anchor unknown')
  const start = Math.max(0, end - limit)
  const page = messages.slice(start, end)
  const hasEarlier = start > 0 || earlierOmitted
  // 标题多半就是客户的第一句话，里面可能贴着密钥。
  const title = rest.title === null ? null : redactChatContentText(rest.title, [])
  return { ...rest, title, messages: page, hasEarlier, nextBeforeMessageId: hasEarlier ? page[0]?.messageId ?? null : null }
}

/**
 * 三家旧对话的只读入口。只读工具自己的记录：不发模型请求、不取密钥、不写工具的文件，也不缓存，
 * 换了账号就用那个账号的目录重新建一个。读不到一律报错，绝不拿空列表冒充“这条对话没有内容”。
 */
export function createNativeChatHistoryReader(options: NativeChatHistoryReaderOptions): NativeChatHistoryReader {
  const sources: Record<NativeChatHistoryProviderId, NativeChatHistorySource | null> = {
    codex: options.codex ? createCodexHistorySource(options.codex) : null,
    claude: options.claude ? createClaudeHistorySource(options.claude) : null,
    deepseek: options.deepseek ? createDeepSeekHistorySource(options.deepseek) : null,
  }

  async function readPage(input: NativeChatHistoryReadInput): Promise<NativeChatHistoryPage> {
    const { providerId, nativeSessionId, projectFolder, beforeMessageId, signal } = input
    const limit = input.limit ?? DEFAULT_PAGE_SIZE
    if (
      typeof providerId !== 'string'
      || typeof nativeSessionId !== 'string'
      || typeof projectFolder !== 'string'
      || !path.isAbsolute(projectFolder)
      || (beforeMessageId !== undefined && (typeof beforeMessageId !== 'string' || !beforeMessageId))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE
    ) throw invalidInput('history input invalid')
    const source = isHistoryProviderId(providerId) ? sources[providerId] : null
    if (!source) throw historyReadFailed('history source not configured')

    function isEnough(messages: readonly HistoryMessageRecord[]): boolean {
      const end = beforeMessageId === undefined
        ? messages.length
        : messages.findIndex((message) => message.messageId === beforeMessageId)
      return end >= limit
    }
    const transcript = await source({ nativeSessionId, projectFolder, signal, isEnough })
    // 等文件写稳、解压都要一会儿，这中间客户可能已经切走，甚至换了账号：读完了也不能再交出去。
    if (signal?.aborted) throw historyReadFailed('history read aborted')
    if (transcript.messages.length === 0) throw historyReadFailed('record holds no messages')
    return cutPage(transcript, beforeMessageId, limit)
  }

  return {
    async read(input): Promise<NativeChatResult<NativeChatHistoryPage>> {
      try {
        return { ok: true, data: await readPage(input) }
      } catch (error) {
        const known = error instanceof NativeChatAdapterError ? error : historyReadFailed('unexpected failure')
        options.log?.('native-chat.history.failed', { providerId: String(input.providerId).slice(0, 40), reason: known.message })
        return { ok: false, error: mapErrorToNativeChatError(known) }
      }
    },
  }
}
