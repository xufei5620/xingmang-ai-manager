import { useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import type { WorkHistoryItem, WorkHistorySection } from '../../../core/works-contract'
import { Button, IconButton, Segmented, type SegmentedOption } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon, type IconName } from '../../ui/Icon'
import { PageStatus, WorkingLabel } from '../shared/PageStatus'
import type { WorkHistoryProps } from './types'
import './work-history.css'

const sections: readonly SegmentedOption<WorkHistorySection>[] = [
  { value: 'conversation', label: '对话' },
  { value: 'media', label: '图片和视频' },
  { value: 'canvas', label: '画布' },
  { value: 'studio', label: '剪辑' },
]

const kinds: Record<WorkHistoryItem['kind'], { icon: IconName; label: string }> = {
  conversation: { icon: 'messages-square', label: '对话' },
  phrases: { icon: 'notebook-pen', label: '常用的话' },
  image: { icon: 'image', label: '图片' },
  video: { icon: 'video', label: '视频' },
  canvas: { icon: 'brush', label: '画布' },
  prompts: { icon: 'notebook-pen', label: '画布提示词' },
  studio: { icon: 'clapperboard', label: '剪辑' },
}

// 三种都不替客户保证原件还在：这里只看得见读没读到。
const problems: Record<Exclude<WorkHistoryItem['state'], 'ready'>, string> = {
  offline: '素材文件夹的硬盘没有接上，接好后再来看',
  missing: '找不到原文件，可能移走或删除了',
  damaged: '这一件现在读不出来',
}

function stepSection(event: KeyboardEvent<HTMLDivElement>) {
  if (!(event.target instanceof HTMLButtonElement) || event.altKey || event.ctrlKey || event.metaKey) return
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
  if (!step) return
  const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
  const index = options.indexOf(event.target)
  if (index < 0) return
  event.preventDefault()
  const next = options[(index + step + options.length) % options.length]
  next.focus()
  next.click()
}

function HistoryEntry({ item, onOpen }: { item: WorkHistoryItem; onOpen: WorkHistoryProps['onOpen'] }) {
  const { icon, label } = kinds[item.kind]
  const problem = item.state === 'ready' ? undefined : problems[item.state]
  const content = (
    <>
      <span className="app-history-icon"><Icon name={problem ? 'triangle-alert' : icon} size={20} /></span>
      <span className="app-history-copy">
        <b title={item.title}>{item.title}</b>
        <small>{problem ?? (item.preview || label)}</small>
      </span>
    </>
  )
  return (
    <li className="page-card">
      {problem
        ? <div className="app-history-entry unavailable">{content}</div>
        : <button type="button" className="app-history-entry" aria-label={`查看${item.title}`} onClick={() => onOpen(item)}>
            {content}<Icon name="chevron-right" size={16} />
          </button>}
    </li>
  )
}

function HistoryPager({ page, query, busy, onList }: WorkHistoryProps) {
  const { section, offset, limit, total } = page
  const pages = Math.ceil(total / limit)
  const current = Math.floor(offset / limit) + 1
  function go(next: number) {
    // 重读时保留当前按钮的键盘焦点，aria-disabled 要在这里拦住重复翻页。
    if (!busy) onList(section, query, next)
  }
  return (
    <div className="app-history-pager">
      {busy ? <WorkingLabel>正在读取以前的内容</WorkingLabel> : <span role="status">{query ? '找到' : '共'} {total} 件</span>}
      {pages > 1 && (
        <>
          <Button small variant="quiet" disabled={current === 1} aria-disabled={busy || undefined} onClick={() => go(0)}>最新一页</Button>
          <IconButton icon="chevron-left" label="上一页" disabled={current === 1} aria-disabled={busy || undefined} onClick={() => go(offset - limit)} />
          <span aria-live="polite">第 {current} / {pages} 页</span>
          <IconButton icon="chevron-right" label="下一页" disabled={current === pages} aria-disabled={busy || undefined} onClick={() => go(offset + limit)} />
          <Button small variant="quiet" disabled={current === pages} aria-disabled={busy || undefined} onClick={() => go((pages - 1) * limit)}>最早一页</Button>
        </>
      )}
    </div>
  )
}

function HistoryDetail({ detail, onClose, onOpen, onCopy, onContinue }: WorkHistoryProps) {
  if (!detail) return null
  const { item, text, failed } = detail
  const conversation = item.kind === 'conversation' && !failed ? text : undefined
  const copyable = item.kind === 'phrases' || item.kind === 'prompts' ? failed ? undefined : text : conversation
  return (
    <Dialog label={item.title} width={640} className="app-history-detail" onClose={onClose} closeOnScrim>
      <h2 title={item.title}>{item.title}</h2>
      {failed
        ? <p role="alert">这一件现在读不出来，请重新读取</p>
        : text === undefined
          ? <WorkingLabel>正在读取内容</WorkingLabel>
          : <div className="app-history-text" role="region" aria-label={`${kinds[item.kind].label}内容`} tabIndex={0}>{text || '没有文字内容'}</div>}
      {conversation && <p>接着聊会把这段对话放进输入框，不会自动发送。</p>}
      <div className="xm-dialog-actions">
        <Button data-autofocus onClick={onClose}>关闭</Button>
        {failed && <Button onClick={() => onOpen(item)}><Icon name="refresh-cw" size={16} />重新读取</Button>}
        {copyable && <Button onClick={() => onCopy(copyable)}><Icon name="copy" size={16} />复制文字</Button>}
        {conversation && <Button variant="primary" onClick={() => onContinue(conversation)}>接着聊<Icon name="arrow-right" size={16} /></Button>}
      </div>
    </Dialog>
  )
}

export function WorkHistory(props: WorkHistoryProps) {
  const { page, query, busy, error, revealMedia, onList, onOpen } = props
  const section = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (!revealMedia || page.section !== 'media' || !section.current) return
    section.current.scrollIntoView({ block: 'start' })
    section.current.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus({ preventScroll: true })
  }, [revealMedia, page])
  return (
    <section className="app-history" aria-label="以前的内容" ref={section}>
      <div className="app-history-tools" onKeyDown={stepSection}>
        <h3><Icon name="history" size={18} />以前的内容</h3>
        <Segmented label="内容分类" options={sections} value={page.section} onChange={(section) => {
          if (section !== page.section) onList(section, '', 0)
        }} />
        <label className="app-history-search">
          <Icon name="search" size={16} />
          <input type="search" autoComplete="off" aria-label="按名字搜索" placeholder="按名字搜索" maxLength={128} value={query} onChange={(event) => onList(page.section, event.target.value, 0)} />
        </label>
      </div>
      {(busy || (!error && page.items.length > 0)) && <HistoryPager {...props} />}
      {!busy && error && <PageStatus loading="正在读取以前的内容" failure={error} onRetry={() => onList(page.section, query, page.offset)} />}
      {!busy && !error && (page.items.length === 0
        ? <p className="app-history-empty" role="status">{query ? '没有找到符合的内容，试试别的名字' : '这一类还没有内容'}</p>
        : (
          <ul className="app-center-grid app-history-grid">
            {page.items.map((item) => <HistoryEntry key={item.id} item={item} onOpen={onOpen} />)}
          </ul>
        ))}
      <HistoryDetail {...props} />
    </section>
  )
}
