import { memo, useId, useState } from 'react'
import type { ChatFileChangeItem, ChatFileChangeKind, ChatTurnFileChanges } from '../../../core/chat-contract'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { parseDiff } from './diff'
import { iconForFile, revealHidden } from './format'

export type FileDiff =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; text: string; truncated: boolean }

export interface FileChangeActions {
  /** 点开一个文本文件时才去取改动内容。 */
  onRequestDiff(changeId: string): void
  onOpenFile(changeId: string): void
  onRevealFile(changeId: string): void
  /** 没有就不显示“打开文件夹”。 */
  onOpenFolder?(): void
}

interface FileRowProps {
  name: string
  kind?: ChatFileChangeKind
  linesAdded?: number
  linesRemoved?: number
  /** 只在删除清单里写大小。 */
  sizeLabel?: string
  /** 展开看改动；没有就点了直接打开。 */
  diff?: FileDiff
  expandable?: boolean
  openHint?: string
  onOpen?(): void
  onExpand?(): void
}

const kindLabels: Readonly<Record<ChatFileChangeKind, string>> = { added: '新建', modified: '修改', deleted: '已删除', renamed: '改名' }

export function DiffView({ diff }: { diff: FileDiff }) {
  if (diff.status !== 'ready') return <div className="conversation-diff-note" role="status">{diff.status === 'loading' ? '正在读取改动' : '改动内容读取失败'}</div>
  return (
    <div className="conversation-diff" tabIndex={0} role="group" aria-label="改动内容">
      <div>
        {parseDiff(diff.text).map(({ kind, line, text }, index) => kind === 'gap'
          ? <div key={index} className="gap">⋯</div>
          : <div key={index} className={kind === 'context' ? undefined : kind}><i>{line}</i><u>{kind === 'added' ? '+' : kind === 'removed' ? '−' : ' '}</u>{revealHidden(text) || ' '}</div>)}
        {diff.truncated && <div className="gap">内容较长，仅显示开头部分</div>}
      </div>
    </div>
  )
}

export function FileRow({ name, kind, linesAdded, linesRemoved, sizeLabel, diff, expandable, openHint, onOpen, onExpand }: FileRowProps) {
  const [open, setOpen] = useState(false)
  const details = useId()
  const deleted = kind === 'deleted'
  const shown = revealHidden(name)
  const content = (
    <>
      <Icon name={iconForFile(name)} size={17} />
      <span className="conversation-file-name xm-nowrap" title={shown}>{shown}</span>
      <span className="conversation-file-lines xm-number">{linesAdded ? <i className="added">+{linesAdded}</i> : null}{linesRemoved ? <i className="removed">−{linesRemoved}</i> : null}</span>
      {kind && <span className={classNames('conversation-file-kind', kind)}>{kindLabels[kind]}</span>}
      {sizeLabel !== undefined && <span className="conversation-file-size xm-number">{sizeLabel}</span>}
    </>
  )
  if (deleted || (!expandable && !onOpen)) return <div className={classNames('conversation-file', deleted && 'deleted')}>{content}{deleted && <i className="conversation-file-gap" />}</div>
  if (!expandable) return <button type="button" className="conversation-file" title={openHint} onClick={onOpen}>{content}<Icon name="arrow-up-right" size={16} /></button>
  function toggle() {
    if (!open) onExpand?.()
    setOpen(!open)
  }
  return (
    <>
      <button type="button" className="conversation-file" aria-expanded={open} aria-controls={open ? details : undefined} onClick={toggle}>{content}<Icon name={open ? 'chevron-down' : 'chevron-right'} size={16} /></button>
      {open && <div id={details}><DiffView diff={diff ?? { status: 'loading' }} /></div>}
    </>
  )
}

export interface FileChangesProps extends FileChangeActions {
  changes: ChatTurnFileChanges
  diffs: Readonly<Record<string, FileDiff>>
  isSystemOpenable(relativePath: string): boolean
}

const maximumRows = 8
const shortenedRows = 6

export function ChangeRow({ item, diffs, isSystemOpenable, onRequestDiff, onOpenFile, onRevealFile }: { item: ChatFileChangeItem } & Omit<FileChangesProps, 'changes'>) {
  const openable = isSystemOpenable(item.relativePath)
  const expandable = item.isText && item.diffAvailable
  const name = item.relativePath.split(/[\\/]/).at(-1) ?? item.relativePath
  return (
    <FileRow
      name={item.relativePath}
      kind={item.kind}
      linesAdded={expandable ? item.linesAdded : undefined}
      linesRemoved={expandable ? item.linesRemoved : undefined}
      expandable={expandable}
      diff={diffs[item.changeId]}
      openHint={openable ? `打开 ${name}` : '在文件夹中显示'}
      onOpen={() => openable ? onOpenFile(item.changeId) : onRevealFile(item.changeId)}
      onExpand={() => onRequestDiff(item.changeId)}
    />
  )
}

export const FileChanges = memo(function FileChanges({ changes, ...rest }: FileChangesProps) {
  const [showAll, setShowAll] = useState(false)
  const { items, totalCount, complete } = changes
  const shortened = !showAll && items.length > maximumRows
  const visible = shortened ? items.slice(0, shortenedRows) : items
  // 清单本身就给不全时，余下的点了也看不到，只写个数。
  const missing = Math.max(0, totalCount - items.length)
  return (
    <section className="conversation-files" aria-label="文件改动">
      <div className="conversation-files-title">
        <b>已修改 {Math.max(totalCount, items.length)} 个文件</b>
        {rest.onOpenFolder && <Button variant="quiet" onClick={rest.onOpenFolder}><Icon name="folder-open" size={16} />打开文件夹</Button>}
      </div>
      {visible.map((item) => <ChangeRow key={item.changeId} item={item} {...rest} />)}
      {shortened && <button type="button" className="conversation-file more" onClick={() => setShowAll(true)}>其余 {items.length - shortenedRows + missing} 个文件<Icon name="chevron-down" size={16} /></button>}
      {!shortened && missing > 0 && <div className="conversation-file note">其余 {missing} 个文件未列出</div>}
      {!complete && <div className="conversation-file note">可能还有其他改动</div>}
    </section>
  )
})
