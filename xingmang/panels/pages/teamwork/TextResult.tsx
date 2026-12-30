import { useState } from 'react'
import type { TeamworkTextPreview } from '../../../core/teamwork-contract'
import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { Markdown } from '../conversation/Markdown'
import { hasFileResult } from './task-state'
import type { Teamwork, TeamworkTask } from './types'

export function hasTextResult(task: TeamworkTask): boolean {
  if (task.artifact?.exists || task.artifact?.undone || task.status === 'skipped' || task.status === 'reworking') return false
  return (task.status === 'completed' || task.phase === 'review') && Boolean(task.executionNotice || task.resultText?.trim())
}

/** 主任务只交了摘要时，其他步骤的原稿仍归各自的步骤。旧记录没有任何正文时保留已有的预览。 */
export function findTextResult(teamwork: Teamwork, primary: TeamworkTask | undefined, hasPreview: boolean): { task: TeamworkTask; missing?: string } | undefined {
  if (teamwork.phase !== 'completed' || !primary || primary.artifact?.exists || primary.artifact?.undone) return undefined
  if (hasTextResult(primary)) return { task: primary }
  if (primary.artifact) return { task: primary, missing: '文件未生成，也未收到定稿正文' }
  if (primary.status !== 'completed' || hasFileResult(teamwork)) return undefined
  const hasDraft = teamwork.tasks.some((task) => task.status === 'completed' && task.resultText?.trim())
  if (!hasDraft && hasPreview) return undefined
  return { task: primary, missing: hasDraft ? '未收到定稿正文，可在分工中查看各步骤的原稿' : '未收到定稿正文' }
}

/** 原文只作为文字显示。连续的表格行一起左右滚动，正文照常换行。 */
function TextBody({ text }: { text: string }) {
  const blocks = text.split(/((?:^[ \t]*\|[^\n]*\|[ \t]*(?:\r?\n|$)){2,})/m)
  return <div className="teamwork-text loose">{blocks.map((block, index) => index % 2
    ? <span className="teamwork-text-table" role="group" aria-label="表格" tabIndex={0} key={index}>{block}</span>
    : block)}</div>
}

function ResultHeading({ title, text, onCopy }: { title: string; text: string; onCopy?(text: string): void }) {
  return (
    <header>
      <b className="teamwork-fill" title={title}>{title}</b>
      {onCopy && <Button small aria-label="复制原文" onClick={() => onCopy(text)}><Icon name="copy" size={15} />复制原文</Button>}
    </header>
  )
}

/** 和对话一样，网页地址只供客户复制，不让文档直接打开网页或加载远程图片。 */
export function TextFileResult({ preview, onCopy }: { preview: TeamworkTextPreview; onCopy(text: string): void }) {
  const [link, setLink] = useState<string>()
  const close = () => setLink(undefined)
  const { name, format, text } = preview
  return (
    <section className="teamwork-text-result" data-format={format} aria-label={name}>
      <ResultHeading title={name} text={text} onCopy={onCopy} />
      {format === 'markdown'
        ? <Markdown text={text} onOpenLink={setLink} onCopy={onCopy} />
        : <TextBody text={text} />}
      {link && (
        <Dialog label="复制链接" width={440} className="teamwork-link-dialog" onClose={close}>
          <h2>复制这个链接？</h2>
          <p>请核对网址，复制后可在浏览器中打开。</p>
          <div className="teamwork-link-address" dir="ltr" tabIndex={0}>{link}</div>
          <div className="xm-dialog-actions">
            <Button data-autofocus onClick={close}>取消</Button>
            <Button variant="primary" onClick={() => { close(); onCopy(link) }}>复制链接</Button>
          </div>
        </Dialog>
      )}
    </section>
  )
}

export function TextResult({ task, title, onCopyResult }: { task: TeamworkTask; title: string; onCopyResult?(text: string): void }) {
  const [expanded, setExpanded] = useState(false)
  const { resultText, executionNotice } = task
  const returned = task.status === 'needs-decision' && task.phase === 'review' && task.reviews.at(-1)?.verdict === 'returned'
  const heading = returned ? '写手原稿（未通过检查）' : executionNotice ? '写手原稿（操作结果以记录为准）' : title
  return (
    <>
      {task.artifact && !task.artifact.exists && <div className="teamwork-text">文件未生成，以下是 AI 的回复。</div>}
      {executionNotice && (
        <div className="teamwork-text teamwork-execution-notice">
          {executionNotice}
          {task.reviews.at(-1)?.verdict === 'failed' && <div>未能完整检查。</div>}
          {resultText?.trim() && <Button small aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起写手原稿' : '查看写手原稿'}</Button>}
        </div>
      )}
      {resultText?.trim() && (!executionNotice || expanded) && (
        <section className="teamwork-text-result">
          <ResultHeading title={heading} text={resultText} onCopy={onCopyResult} />
          <TextBody text={resultText} />
        </section>
      )}
    </>
  )
}
