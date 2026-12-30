import { useId, useState, type ReactNode } from 'react'
import type { GroupChatAdoptInput, GroupChatAdoptionPreview, GroupChatConflict, GroupChatConflictChoice, GroupChatDeletionPreview, GroupChatMemberOption, GroupChatUndoPreview, GroupChatView } from '../../../core/group-chat-contract'
import { classNames } from '../../ui/class-names'
import { Button, Segmented, SettlingButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon, type IconName } from '../../ui/Icon'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { useSubmitOnceShown } from '../../ui/use-submit-once'
import { formatClock, formatFileSize, iconForFile, revealHidden } from '../conversation/format'
import { logoOf, versionLabel } from './group-chat-state'

const fileTones: Partial<Record<IconName, string>> = { image: 'image', sheet: 'sheet', package: 'package' }

function DialogFile({ name, detail, children }: { name: string; detail?: string; children?: ReactNode }) {
  const icon = iconForFile(name)
  return (
    <div className="group-chat-dialog-file">
      <span className={classNames('group-chat-file-icon', fileTones[icon])}><Icon name={icon === 'file-code' ? 'file-text' : icon} size={18} /></span>
      <div className="xm-spacer"><b title={revealHidden(name)}>{revealHidden(name)}</b>{detail && <span title={detail}>{detail}</span>}</div>
      {children}
    </div>
  )
}

const choices = [{ value: 'both', label: '保留两份' }, { value: 'new', label: '使用新版' }, { value: 'mine', label: '保留原版' }] as const

function conflictReason({ reason, modifiedAt }: GroupChatConflict): string {
  if (reason === 'removed') return '你已删除'
  if (reason === 'exists') return '已有同名文件'
  const time = modifiedAt === null ? '' : formatClock(modifiedAt)
  return time ? `你于 ${time} 修改过` : '你修改过'
}

function describeConflict(conflict: GroupChatConflict, choice: GroupChatConflictChoice): string {
  const result = choice === 'both' ? `此版本另存为 ${conflict.copyName}` : choice === 'new' ? '使用此版本，可撤销' : conflict.reason === 'removed' ? '不恢复' : '保留你的版本'
  return `${conflictReason(conflict)}，${result}`
}

/** “新增 7 个、修改 2 个文件，以下 3 个需要确认。” */
export function describeAdoption({ added, modified, conflicts, deletions }: GroupChatAdoptionPreview): string {
  const parts = [...(added.length ? [`新增 ${added.length} 个`] : []), ...(modified.length ? [`修改 ${modified.length} 个`] : [])]
  const asking = conflicts.length + deletions.length
  const changes = parts.length ? `${parts.join('、')}文件` : ''
  if (!asking) return changes ? `${changes}，写入后可撤销。` : '项目中的文件与此版本一致。'
  return `${changes ? `${changes}，` : ''}以下 ${asking} 个需要确认。`
}

function Paths({ title, names }: { title: string; names: ReadonlyArray<string> }) {
  if (names.length === 0) return null
  return <><b>{title}</b>{names.map((name) => <span key={name}>{revealHidden(name)}</span>)}</>
}

interface AdoptDialogProps {
  /** 原来的文件夹不在了，这次另建一个。 */
  replacesMissingFolder?: boolean
  preview: GroupChatAdoptionPreview
  /** 这份清单是哪个群聊的，用来看这一家有没有做过好几版。 */
  group?: Pick<GroupChatView, 'members'>
  /** 正在写，0 到 100。 */
  writePercent?: number | null
  members: ReadonlyArray<GroupChatMemberOption>
  busy?: boolean
  onAdopt(input: GroupChatAdoptInput): void
  onClose(): void
}

/** 写进项目之前一律先经过这里：新增、修改、要删的都列出来，删除另外勾。换一份预览要换 key，不沿用上一份的选择。 */
export function AdoptDialog({ preview, group, writePercent = null, replacesMissingFolder, members, busy, onAdopt, onClose }: AdoptDialogProps) {
  const { providerId, folderName, conflicts, deletions, added, modified } = preview
  const asking = conflicts.length + deletions.length > 0
  // 用 Map：文件可以叫 constructor，空对象上查得到同名的东西。
  const [chosen, setChosen] = useState<ReadonlyMap<string, GroupChatConflictChoice>>(new Map())
  const [deleting, setDeleting] = useState<ReadonlyArray<string>>([])
  const [listOpen, setListOpen] = useState(!asking)
  const listId = useId()
  const logo = logoOf(providerId)
  const name = members.find((member) => member.providerId === providerId)?.displayName ?? 'AI'
  const label = versionLabel(group, preview)
  // 没有要写的也能采用：记下选的是哪一家，接着改才改它的。
  const nothing = added.length + modified.length === 0 && !asking
  const [sent, setSent] = useState(false)
  // 写到一半关掉弹窗停不下写入，只会让客户以为取消了。
  const writing = sent && busy === true
  const close = () => { if (!writing) onClose() }
  const adopt = () => {
    setSent(true)
    onAdopt({
      previewId: preview.previewId,
      conflictChoices: Object.fromEntries(conflicts.map(({ relativePath }) => [relativePath, chosen.get(relativePath) ?? 'both'])),
      deletePaths: deleting,
    })
  }
  return (
    <Dialog label={`写入${folderName}`} width={720} className="group-chat-dialog" onClose={close}>
      <div className="group-chat-dialog-title">{logo && <ProviderBadge name={logo} />}<h2>{replacesMissingFolder ? `将 ${name} 的${label}保存到新文件夹“${folderName}”` : `将 ${name} 的${label}写入“${folderName}”`}</h2></div>
      {added.length + modified.length > 0
        ? <button type="button" className="group-chat-dialog-summary" aria-expanded={listOpen} aria-controls={listId} title={listOpen ? '收起文件' : '查看文件'} onClick={() => setListOpen(!listOpen)}>{describeAdoption(preview)}<Icon name={listOpen ? 'chevron-up' : 'chevron-down'} size={15} /></button>
        : <p>{describeAdoption(preview)}</p>}
      {listOpen && added.length + modified.length > 0 && <div id={listId} className="group-chat-dialog-paths" tabIndex={0} role="group" aria-label="将写入的文件"><Paths title="新增" names={added} /><Paths title="修改" names={modified} /></div>}
      {conflicts.length > 0 && (
        <>
          <h3>存在冲突的文件</h3>
          <div className="group-chat-dialog-files">
            {conflicts.map((conflict) => {
              const choice = chosen.get(conflict.relativePath) ?? 'both'
              return (
                <DialogFile key={conflict.relativePath} name={conflict.relativePath} detail={describeConflict(conflict, choice)}>
                  <Segmented label={`${conflict.relativePath} 怎么处理`} options={choices} value={choice} onChange={(value) => setChosen(new Map(chosen).set(conflict.relativePath, value))} />
                </DialogFile>
              )
            })}
          </div>
        </>
      )}
      {deletions.length > 0 && (
        <>
          <h3>此版本已删除的文件</h3>
          <div className="group-chat-dialog-files">
            {deletions.map(({ relativePath, editedByCustomer }) => {
              const checked = deleting.includes(relativePath)
              const detail = [...(editedByCustomer ? ['你修改过'] : []), ...(checked ? ['将被删除，可撤销'] : [])].join('，')
              return (
                <DialogFile key={relativePath} name={relativePath} detail={detail}>
                  <button type="button" role="checkbox" aria-checked={checked} aria-label={`同时删除 ${relativePath}`} className="group-chat-check" onClick={() => setDeleting(checked ? deleting.filter((path) => path !== relativePath) : [...deleting, relativePath])}><i><Icon name="check" size={13} /></i>同时删除</button>
                </DialogFile>
              )
            })}
          </div>
        </>
      )}
      <div className="group-chat-dialog-actions">
        <Button data-autofocus disabled={writing} onClick={close}>取消</Button>
        <Button variant="primary" disabled={busy} onClick={adopt}>{writePercent !== null ? `写入中 ${writePercent}%` : nothing ? '采用' : '写入'}</Button>
      </div>
    </Dialog>
  )
}

interface ConfirmUndoProps {
  title: string
  preview: GroupChatUndoPreview
  busy?: boolean
  onConfirm(previewId: string): void
  onClose(): void
}

export function ConfirmUndoDialog(props: ConfirmUndoProps) {
  const [sent, setSent] = useState(false)
  // 刚收到清单时，等主进程的那一笔可能还没结束，取消仍要能聚焦。真正开始改文件后才不能关。
  const writing = sent && props.busy === true
  const close = () => { if (!writing) props.onClose() }
  return (
    <Dialog label={`撤销“${revealHidden(props.title)}”的上次写入`} width={600} className="group-chat-dialog group-chat-confirm-undo" onClose={close}>
      <UndoConfirmation {...props} writing={writing} onClose={close} onConfirm={(id) => { setSent(true); props.onConfirm(id) }} />
    </Dialog>
  )
}

export function UndoConfirmation({ title, preview, busy, writing, onConfirm, onClose }: ConfirmUndoProps & { writing?: boolean }) {
  const { folderName, restore, remove, removeDirectories = [], kept, blocked } = preview
  const deleting = remove.length + removeDirectories.length > 0
  const guard = useSubmitOnceShown({ submitting: busy })
  const groups = [
    { action: '改回写入前', names: restore },
    { action: '永久删除', names: remove, danger: true },
    { action: '上次写入时新建的文件夹', names: removeDirectories, danger: true },
    { action: '保留当前版本', names: kept },
    { action: '暂时无法处理', names: blocked },
  ].filter(({ names }) => names.length > 0)
  return (
    <>
      <h2>撤销“{revealHidden(title)}”的上次写入？</h2>
      <p>
        {restore.length === 0 && !deleting ? `不会改动“${revealHidden(folderName)}”中的文件。` : `将按以下清单处理“${revealHidden(folderName)}”中的内容。`}
        {deleting && <strong>
          {remove.length > 0 && `其中 ${remove.length} 个文件将永久删除。`}
          {removeDirectories.length > 0 && '下列文件夹空了才会删除。'}
          删除后不进回收站。
        </strong>}
      </p>
      {groups.length > 0 && (
        <div className="group-chat-dialog-paths" tabIndex={0} role="group" aria-label="撤销涉及的文件">
          {groups.map(({ action, names, danger }) => (
            <div key={action} role="group" aria-label={action}>
              <b className={danger ? 'danger' : undefined}>{action}（{names.length} 个）</b>
              {names.map((name) => <span key={name}>{revealHidden(name).replaceAll('\n', '\\n').replaceAll('\t', '\\t')}</span>)}
            </div>
          ))}
        </div>
      )}
      <p>{blocked.length > 0 ? '有文件暂时无法处理。将保留备份和“已采用”状态，可稍后重试。' : '确认后，这个版本将不再标为“已采用”。'}</p>
      <div className="group-chat-dialog-actions">
        <Button data-autofocus disabled={writing} onClick={onClose}>取消</Button>
        <SettlingButton variant={deleting ? 'danger' : 'primary'} guard={guard} disabled={busy} onSubmit={() => onConfirm(preview.previewId)}>{writing ? '正在撤销' : '确认撤销'}</SettlingButton>
      </div>
    </>
  )
}

interface UndoDialogProps {
  restored: number
  summary?: string
  kept: ReadonlyArray<string>
  blocked: ReadonlyArray<string>
  busy?: boolean
  onOpenFile(relativePath: string): void
  onRetry(): void
  onClose(): void
}

export function UndoDialog(props: UndoDialogProps) {
  return <Dialog label="撤销" width={720} className="group-chat-dialog" onClose={props.onClose}><UndoReport {...props} /></Dialog>
}

export function UndoReport({ restored, summary, kept, blocked, busy, onOpenFile, onRetry, onClose }: UndoDialogProps) {
  const first = kept.length > 0 ? 'group-chat-dialog-files' : 'group-chat-dialog-files first'
  return (
    <>
      <h2>已撤销 {restored} 个文件，{kept.length + blocked.length} 个未撤销</h2>
      {summary && <p>{summary}。</p>}
      {kept.length > 0 && (
        <>
          <p>以下文件在写入后又有修改，已保留当前版本。</p>
          <div className="group-chat-dialog-files first">
            {kept.map((name) => <DialogFile key={name} name={name}><Button onClick={() => onOpenFile(name)}>打开</Button></DialogFile>)}
          </div>
        </>
      )}
      {blocked.length > 0 && (
        <>
          {kept.length > 0 ? <h3>暂时无法撤销的文件</h3> : <p>以下文件可能正在使用，请关闭后重试。</p>}
          <div className={first}>{blocked.map((name) => <DialogFile key={name} name={name} detail={kept.length > 0 ? '可能正在使用，请关闭后重试' : undefined} />)}</div>
        </>
      )}
      <div className="group-chat-dialog-actions">
        {blocked.length > 0
          ? <><Button onClick={onClose}>关闭</Button><Button variant="primary" data-autofocus disabled={busy} onClick={onRetry}>重试</Button></>
          : <Button variant="primary" data-autofocus onClick={onClose}>完成</Button>}
      </div>
    </>
  )
}

export function ReplaceVersionDialog({ versions, busy, onConfirm, onClose }: { versions: readonly string[]; busy?: boolean; onConfirm(): void; onClose(): void }) {
  const guard = useSubmitOnceShown({ submitting: busy })
  return (
    <Dialog label="换回旧版并发送" width={480} className="group-chat-dialog" onClose={onClose}>
      <h2>放弃未完成的修改？</h2>
      <p>这次追问将从{versions.join('、')}开始。未完成的修改会被覆盖，无法恢复。</p>
      <p>要保留这些修改，请取消后回到卡片接着做。</p>
      <div className="group-chat-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <SettlingButton variant="danger" guard={guard} disabled={busy} onSubmit={onConfirm}>换回旧版并发送</SettlingButton>
      </div>
    </Dialog>
  )
}

export function KeepDialog({ fileCount, busy, onKeep, onClose }: { fileCount: number; busy?: boolean; onKeep(): void; onClose(): void }) {
  return (
    <Dialog label="保留现状" width={480} className="group-chat-dialog" onClose={onClose}>
      <h2>保留这 {fileCount} 个文件的现状？</h2>
      <p>现在的文件保持不变。写入前的备份将一并删除，以后不能再改回。</p>
      <div className="group-chat-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <Button variant="primary" disabled={busy} onClick={onKeep}>保留现状</Button>
      </div>
    </Dialog>
  )
}

export function DeleteDialog({ title, preview, members, busy, onDelete, onClose }: { title: string; preview: GroupChatDeletionPreview; members: ReadonlyArray<GroupChatMemberOption>; busy?: boolean; onDelete(): void; onClose(): void }) {
  const unused = preview.unusedVersions.map(({ providerId, version }) => `${members.find((member) => member.providerId === providerId)?.displayName ?? 'AI'} 版本 ${version}`)
  return (
    <Dialog label={`删除“${title}”`} width={480} className="group-chat-dialog group-chat-delete" onClose={onClose}>
      <h2>删除“{title}”？</h2>
      <p>将删除对话和全部版本，释放 {formatFileSize(preview.totalBytes)}。已采用到项目的文件不受影响。</p>
      <p>删除后无法恢复。如有写入前的备份，也会一并删除，之后不能再撤销写入。</p>
      {unused.length > 0 && <div className="group-chat-dialog-paths" tabIndex={0} role="group" aria-label="还没采用的版本"><b>尚未采用，将一并删除</b>{unused.map((name) => <span key={name}>{name}</span>)}</div>}
      {preview.unrestoredFiles.length > 0 && <div className="group-chat-dialog-paths" tabIndex={0} role="group" aria-label="还没恢复的文件"><b>以下文件尚未改回，写入前的备份将一并删除</b>{preview.unrestoredFiles.map((name) => <span key={name}>{revealHidden(name)}</span>)}</div>}
      <div className="group-chat-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <Button variant="danger" disabled={busy} onClick={onDelete}>删除</Button>
      </div>
    </Dialog>
  )
}
