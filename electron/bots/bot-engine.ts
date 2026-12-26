import type { AiChatMessage } from '../ai-chat-protocol'
import type { CompanionRunOutcome } from './contract'
import type { StoredBot, StoredMaterial, StoredRun } from './bot-schema'

export interface FinishedRun {
  readonly outcome: CompanionRunOutcome
  readonly summary: string
  /** 结果落在 Bot 的哪几项上。 */
  readonly changes: Partial<StoredBot>
}

export interface PreparedRun {
  readonly messages: readonly AiChatMessage[]
  readonly material: StoredMaterial
}

/** 一种 Bot 怎么取材料、怎么读回复。两步都不请求模型，请求只在 bot-session.ts 里发一次。 */
export interface BotEngine {
  prepare(bot: StoredBot, signal: AbortSignal): Promise<PreparedRun | FinishedRun>
  finish(bot: StoredBot, run: StoredRun & { readonly answer: string }, signal: AbortSignal): Promise<FinishedRun>
}
