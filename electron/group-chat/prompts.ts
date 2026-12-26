import { referenceDirectoryName } from './file-rules'

/** 发给 AI 的话。客户写的原样放在最前面，后面只补它看不见的情况，不替客户改要求。 */

export interface FollowUpPrompt {
  readonly text: string
  /** 中途加进来的没看过第一句话，要一起给它。 */
  readonly originalRequest: string | null
  /** 客户换回了旧版，文件已经不是它上次改完的样子。 */
  readonly restoredVersion: number | null
  /** 参考文件在工作文件夹里的位置。 */
  readonly referencePaths: readonly string[]
}

export const continuePrompt = '继续'

export function buildFollowUpPrompt(input: FollowUpPrompt): string {
  const notes: string[] = []
  if (input.restoredVersion !== null) {
    notes.push(`文件夹里的文件已经换回你做的第 ${input.restoredVersion} 版，跟你上次改完的不一样。请先重新读取，再在这一版上修改。`)
  }
  if (input.referencePaths.length > 0) {
    notes.push(`可以参考 ${referenceDirectoryName} 文件夹里的内容：${input.referencePaths.join('、')}。那里只供参考，不要改动，也不要在成品里引用那里的文件。`)
  }
  const request = input.originalRequest === null ? input.text : `${input.originalRequest}\n\n补充要求：\n${input.text}`
  return notes.length === 0 ? request : `${request}\n\n${notes.join('\n')}`
}
