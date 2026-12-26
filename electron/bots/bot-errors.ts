import type { CompanionErrorCode } from './contract'

/** 接口上直接回给客户的失败。文字要能直接显示，不带路径。 */
export class BotRequestError extends Error {
  readonly code: CompanionErrorCode

  constructor(code: CompanionErrorCode, message: string) {
    super(message)
    this.name = 'BotRequestError'
    this.code = code
  }
}

export type BotStepFailure = 'folder-unavailable' | 'folder-not-allowed' | 'other'

/** 运行到哪一步没做成。 */
export class BotStepError extends Error {
  readonly reason: BotStepFailure
  readonly step: string

  constructor(reason: BotStepFailure, step: string, message: string) {
    super(message)
    this.name = 'BotStepError'
    this.reason = reason
    this.step = step
  }
}
