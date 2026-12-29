import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { findPrimaryTask } from './task-state'
import type { Teamwork, TeamworkTask } from './types'

export function hasTextResult(task: TeamworkTask): boolean {
  if (task.artifact || task.status === 'skipped' || task.status === 'reworking') return false
  return (task.status === 'completed' || task.phase === 'review') && Boolean(task.executionNotice || task.resultText?.trim())
}

/** 不能用中间稿替换主文件的预览。只有纯文字任务才回退到最后一项有正文的结果。 */
export function findTextResult(teamwork: Teamwork, primary: TeamworkTask | undefined): TeamworkTask | undefined {
  if (teamwork.phase !== 'completed' || !primary || primary.artifact) return undefined
  if (hasTextResult(primary)) return primary
  const completed = teamwork.tasks.filter((task) => task.status === 'completed')
  if (completed.some((task) => task.artifact)) return undefined
  return findPrimaryTask({ tasks: completed.filter(hasTextResult) })
}

/** 原文只作为文字显示。连续的表格行一起左右滚动，正文照常换行。 */
function TextBody({ text }: { text: string }) {
  const blocks = text.split(/((?:^[ \t]*\|[^\n]*\|[ \t]*(?:\r?\n|$)){2,})/m)
  return <div className="teamwork-text loose">{blocks.map((block, index) => index % 2
    ? <span className="teamwork-text-table" role="group" aria-label="表格" tabIndex={0} key={index}>{block}</span>
    : block)}</div>
}

export function TextResult({ task, title, onCopyResult }: { task: TeamworkTask; title: string; onCopyResult?(text: string): void }) {
  const { resultText, executionNotice } = task
  if (executionNotice) return <div className="teamwork-text teamwork-execution-notice">{executionNotice}</div>
  if (!resultText) return null
  return (
    <section className="teamwork-text-result">
      <header>
        <b className="teamwork-fill" title={title}>{title}</b>
        {onCopyResult && <Button small aria-label="复制原文" onClick={() => onCopyResult(resultText)}><Icon name="copy" size={15} />复制原文</Button>}
      </header>
      <TextBody text={resultText} />
    </section>
  )
}
