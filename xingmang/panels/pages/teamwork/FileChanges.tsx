import { useState } from 'react'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { fileChangeLabels, findProvider, planUndo } from './task-state'
import type { TeamworkFileChange, TeamworkProvider } from './types'

export function EmptyResult({ label, onOpenFolder }: { label: string; onOpenFolder?(): void }) {
  return (
    <div className="teamwork-empty">
      <img src={emptyBird} height="130" alt="" />
      <b>{label}</b>
      {onOpenFolder && <Button onClick={onOpenFolder}>打开文件夹</Button>}
    </div>
  )
}

export function ResultInFolder({ onOpenFolder }: { onOpenFolder(): void }) {
  return <EmptyResult label="请在文件夹中打开" onOpenFolder={onOpenFolder} />
}

export function FileChangeList({ changes, providers, onOpen }: { changes: ReadonlyArray<TeamworkFileChange>; providers: ReadonlyArray<TeamworkProvider>; onOpen(changeId: string): void }) {
  const remaining = changes.filter(({ undone }) => !undone)
  if (remaining.length === 0) return <EmptyResult label={changes.length > 0 ? '已撤销本次修改' : '暂无文件'} />
  return (
    <ScrollArea>
      {remaining.map(({ id, name, icon, kind, providerId }) => (
        <button key={id} type="button" className={classNames('teamwork-file', kind === 'deleted' && 'deleted')} disabled={kind === 'deleted'} onClick={() => onOpen(id)}>
          <Icon name={icon} size={18} />
          <span className="teamwork-fill" title={name}>{name}</span>
          <small>{findProvider(providers, providerId)?.name}</small>
          <span className="teamwork-tag">{fileChangeLabels[kind]}</span>
        </button>
      ))}
    </ScrollArea>
  )
}

/** 默认全选；客户后来改过的不选，要自己点；退不回来的写明原因。 */
export function UndoDialog({ changes, providers, trashName = '回收站', onUndo, onClose }: { changes: ReadonlyArray<TeamworkFileChange>; providers: ReadonlyArray<TeamworkProvider>; /** 这台电脑上叫什么。 */ trashName?: string; onUndo(changeIds: ReadonlyArray<string>): void; onClose(): void }) {
  const { available, blocked, selectedIds } = planUndo(changes)
  const [chosen, setChosen] = useState(selectedIds)
  // 弹窗开着时清单可能变，已经不能撤销的不能再算进去。
  const selected = chosen.filter((id) => available.some((change) => change.id === id))

  const trashed = available.some(({ id, kind }) => kind === 'created' && selected.includes(id))

  function toggle(id: string) {
    setChosen((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  }

  return (
    <Dialog label="撤销本次修改" width={640} topPercent={15.5556} className="teamwork-undo" onClose={onClose}>
      <IconButton icon="x" iconSize={19} label="关闭" className="teamwork-dialog-close" onClick={onClose} />
      <h2>撤销本次修改</h2>
      {available.some(({ byCommand }) => byCommand) && (
        <p className="teamwork-undo-warning">撤销所选文件的改动时，您在命令运行期间自己保存的修改也会一起退回。</p>
      )}
      {available.length > 0 && (
        <div className="teamwork-card teamwork-undo-list">
          {available.map(({ id, name, icon, kind, providerId, editedByCustomer, editedLater, byCommand }) => {
            const checked = selected.includes(id)
            return (
              <button key={id} type="button" role="checkbox" aria-checked={checked} onClick={() => toggle(id)}>
                <i className="teamwork-check">{checked && <Icon name="check" size={14} />}</i>
                <Icon name={icon} size={18} />
                <span className="teamwork-fill">
                  <b title={name}>{name}</b>
                  {editedByCustomer && <small>完成后您修改过此文件</small>}
                  {byCommand && !editedByCustomer && <small>运行命令期间改动</small>}
                  {editedLater && <small>此后的任务也修改过此文件，会一并撤销</small>}
                </span>
                <span className="teamwork-file-provider">{findProvider(providers, providerId)?.name}</span>
                <span className={classNames('teamwork-tag', kind === 'deleted' && 'plain')}>{fileChangeLabels[kind]}</span>
              </button>
            )
          })}
        </div>
      )}
      {blocked.length > 0 && (
        <>
          <h3>无法撤销</h3>
          <div className="teamwork-card teamwork-undo-blocked">
            {blocked.map(({ id, name, blockedReason }) => <div key={id}><Icon name="circle-slash" size={18} /><span className="teamwork-fill"><b title={name}>{name}</b><small>{blockedReason}</small></span></div>)}
          </div>
        </>
      )}
      <footer><span className="teamwork-fill">已选 {selected.length} 项{trashed && `，新建的文件将移到${trashName}`}</span><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={selected.length === 0} onClick={() => onUndo(selected)}>撤销</Button></footer>
    </Dialog>
  )
}
