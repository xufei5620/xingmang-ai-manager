import type { CompanionRunRecord } from './contract'

/** 同一次运行点「继续」以后编号不变，只有开始时间换了，两样一起才分得清是哪一次停下。 */
export function identifyRun({ runId, outcome, startedAt }: Pick<CompanionRunRecord, 'runId' | 'outcome' | 'startedAt'>): string {
  return `${runId}:${outcome}:${startedAt ?? ''}`
}
