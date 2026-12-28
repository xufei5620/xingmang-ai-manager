import { joinName } from '../shared/text'
import type { DiagnosisIssue, DiagnosisRun } from './types'

export interface DiagnosisHeadline {
  readonly title: string
  readonly detail: string
}

/** 只查了一部分、没查成的，不能写成“未发现问题”。 */
export function describeDiagnosis(run: DiagnosisRun, issueCount: number): DiagnosisHeadline {
  if (run.status === 'idle') return { title: '尚未检测', detail: '检测网络、运行环境与 AI 工具配置' }
  if (run.status === 'running') return { title: joinName('正在检测', run.currentName), detail: run.total > 0 ? `${run.completed} / ${run.total}` : '正在准备检测项目' }
  if (run.status === 'failed') return { title: '检测未完成', detail: run.message || '检测时出现问题，请重新检测' }
  if (run.status === 'stopped') return { title: '检测已停止', detail: `已检测 ${run.completed} / ${run.total} 项` }
  return { title: issueCount > 0 ? `${issueCount} 项需要处理` : '未发现问题', detail: `共检测 ${run.total} 项，${run.finishedLabel}` }
}

/** 进度条的宽度。总数还没报上来时当作 0，不能算出 NaN。 */
export function runningPercent(completed: number, total: number): number {
  return total > 0 ? Math.min(100, Math.max(0, completed / total * 100)) : 0
}

/** 修完一轮怎么说。还剩着不能自动修的，不能写“已全部修复”。 */
export function describeFixes(issues: ReadonlyArray<DiagnosisIssue>, targets: ReadonlyArray<DiagnosisIssue>, failedIds: ReadonlySet<string>): string | null {
  const repaired = targets.filter(({ id }) => !failedIds.has(id))
  const first = repaired[0]
  // 只修一项又没修好，原因已经写在那一行下面，不再弹一遍。
  if (!first) return targets.length > 1 ? `${failedIds.size} 项没能修复` : null
  if (failedIds.size > 0) return `已修复 ${repaired.length} 项，${failedIds.size} 项没能修复`
  if (issues.every(({ id }) => targets.some((target) => target.id === id))) return '已全部修复'
  return targets.length === 1 ? first.fixedLabel : `已修复 ${repaired.length} 项`
}
