import type { AiChatMessage } from '../ai-chat-protocol'
import type { CompanionProgress, CompanionRunOutcome } from './contract'
import type { StoredBot, StoredMaterial, StoredRun } from './bot-schema'

export interface FinishedRun {
  readonly outcome: CompanionRunOutcome
  readonly summary: string
  /** 结果落在 Bot 的哪几项上。 */
  readonly changes: Partial<StoredBot>
  /** 停下来问客户时留着材料，回答以后还用这一份。 */
  readonly keepsRun?: boolean
}

export interface PreparedRun {
  readonly messages: readonly AiChatMessage[]
  readonly material: StoredMaterial
}

export interface EngineContext {
  readonly signal: AbortSignal
  report(progress: CompanionProgress): void
}

/** 一种 Bot 怎么取材料、怎么读回复。两步都不请求模型，请求只在 bot-session.ts 里发一次。 */
export interface BotEngine {
  prepare(bot: StoredBot, context: EngineContext): Promise<PreparedRun | FinishedRun>
  finish(bot: StoredBot, run: StoredRun & { readonly answer: string }, context: EngineContext): Promise<FinishedRun>
}
