import { useRef, useState, type KeyboardEvent } from 'react'
import type { GroupChatFolderInspection, GroupChatMemberOption } from '../../../core/group-chat-contract'
import claudePage from '../../assets/group-chat/claude.webp'
import codexPage from '../../assets/group-chat/codex.webp'
import deepseekPage from '../../assets/group-chat/deepseek.webp'
import type { OpenFeatures } from '../../app/features'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { isImeComposing } from '../../ui/ime'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import { useFileDrop } from '../../ui/use-file-drop'
import { pasteFiles } from '../home/Composer'
import { AttachmentChips } from './AttachmentChips'
import { FolderMenu, FolderTile } from './FolderMenu'
import { chosenMembers, describeBilling, describeFolder, findStartBlock } from './group-chat-state'
import { MemberPicker } from './MemberPicker'
import type { GroupChatActions, GroupChatDraft, GroupChatProject } from './types'

const examples = ['为花店制作官网', '撰写母亲节贺卡文案'] as const
const otherFolder = { icon: 'folder', background: '#dfe9f5' } as const
const samplePages = [deepseekPage, codexPage, claudePage] as const

interface NewGroupChatProps extends Pick<GroupChatActions, 'onDraftChange' | 'onBrowseFolder' | 'onUpload' | 'onPasteFiles' | 'onDropFiles' | 'onStart' | 'onVoice'> {
  openFeatures: OpenFeatures
  members: ReadonlyArray<GroupChatMemberOption>
  projects: ReadonlyArray<GroupChatProject>
  draft: GroupChatDraft
  inspection: GroupChatFolderInspection | null
  busy?: boolean
  starting?: boolean
}

export function NewGroupChat({ openFeatures, members, projects, draft, inspection, busy, starting, onDraftChange, onBrowseFolder, onUpload, onPasteFiles, onDropFiles, onStart, onVoice }: NewGroupChatProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const folderButton = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLFieldSetElement>(null)
  const dropping = useFileDrop(box, starting ? undefined : (dropped) => onDropFiles(null, dropped))
  const { folder } = draft
  const project = folder.kind === 'project' ? projects.find(({ id }) => id === folder.folderId) : undefined
  const folderName = folder.kind === 'none' ? '不使用文件夹' : folder.kind === 'new' ? '新建文件夹' : project?.name ?? (inspection?.folderId === folder.folderId ? inspection.name : '所选文件夹')
  const notices = describeFolder(draft, inspection)
  const block = findStartBlock(draft, members, inspection)
  const ready = block === undefined && !busy && !starting

  function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event.nativeEvent)) return
    event.preventDefault()
    if (ready) onStart()
  }

  const form = (
    <div className="group-chat-new">
      <h1>{starting ? <span role="status">正在发送</span> : '一次提问，多个 AI 同时作答'}</h1>
      <fieldset className="composer" ref={box} data-dropping={dropping || undefined} disabled={starting} style={{ border: 0, minWidth: 0 }}>
        <AttachmentChips attachments={draft.attachments} onChange={(attachments) => onDraftChange({ attachments })} />
        <div className="composer-input"><textarea value={draft.text} disabled={starting} placeholder="输入你的需求" aria-label="输入你的需求" onChange={(event) => onDraftChange({ text: event.target.value })} onKeyDown={sendOnEnter} onPaste={(event) => pasteFiles(event, () => onPasteFiles(null))} /></div>
        <MemberPicker named members={members} chosenIds={draft.providerIds} onChange={(providerIds) => onDraftChange({ providerIds })} />
        {notices.map((notice) => (
          <div key={notice.kind} className={classNames('group-chat-folder-notice', notice.kind === 'secrets' && 'quiet')} role="status">
            <Icon name={notice.kind === 'too-large' ? 'triangle-alert' : notice.kind === 'cloud' ? 'download' : notice.accepted ? 'eye' : 'key-round'} size={17} />
            <span>{notice.text}</span>
            {notice.kind === 'too-large' && <Button onClick={onBrowseFolder}>选择子文件夹</Button>}
            {notice.kind === 'cloud' && !notice.accepted && <Button onClick={() => onDraftChange({ downloadCloudFiles: true })}>下载并使用</Button>}
            {notice.kind !== 'secrets' && !(notice.kind === 'cloud' && notice.accepted) && <Button variant="quiet" onClick={() => onDraftChange({ folder: { kind: 'none' } })}>不使用文件夹</Button>}
            {notice.kind === 'cloud' && notice.accepted && <Button variant="quiet" onClick={() => onDraftChange({ downloadCloudFiles: false })}>取消</Button>}
            {notice.kind === 'secrets' && <Button variant="quiet" onClick={() => onDraftChange({ includeSecretFiles: !notice.accepted })}>{notice.accepted ? '取消' : '仍要提供'}</Button>}
          </div>
        ))}
        <div className="composer-toolbar">
          <IconButton icon="plus" iconSize={20} label="添加图片" onClick={() => onUpload(null)} />
          <button type="button" ref={folderButton} className="group-chat-folder-button" title="工作文件夹" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
            {folder.kind === 'project' ? <FolderTile project={project ?? otherFolder} size={20} /> : <Icon name={folder.kind === 'none' ? 'message-circle' : 'folder-plus'} size={17} />}
            <span>{folderName}</span><Icon name="chevron-down" size={15} />
          </button>
          <span className="group-chat-billing">{describeBilling(chosenMembers(members, draft.providerIds))}</span>
          <span className="xm-spacer" />
          {openFeatures.has('voice') && <IconButton icon="mic" iconSize={19} label="语音输入" onClick={() => onVoice(null)} />}
          <button type="button" className="composer-send" title={block ?? '发送'} aria-label="发送" disabled={!ready} onClick={onStart}><Icon name="arrow-up" size={20} /></button>
        </div>
      </fieldset>
      {!starting && notices.length === 0 && draft.text === '' && (
        <div className="group-chat-examples">
          {examples.map((example) => <button key={example} type="button" onClick={() => onDraftChange({ text: example })}>{example}</button>)}
        </div>
      )}
      {!starting && menuOpen && (
        <Popover compact anchor={folderButton} boundary={box} width={316} label="工作文件夹" onClose={() => setMenuOpen(false)}>
          <PopoverCard>
            <FolderMenu projects={projects} selected={folder} onBrowse={() => { setMenuOpen(false); onBrowseFolder() }} onSelect={(chosen) => { setMenuOpen(false); onDraftChange({ folder: chosen, includeSecretFiles: false, downloadCloudFiles: false }) }} />
          </PopoverCard>
        </Popover>
      )}
    </div>
  )

  return (
    <ScrollArea flashOnOverflow>
      {form}
      <div className="group-chat-fan" aria-hidden="true">{samplePages.map((url) => <img key={url} src={url} alt="" />)}</div>
    </ScrollArea>
  )
}
