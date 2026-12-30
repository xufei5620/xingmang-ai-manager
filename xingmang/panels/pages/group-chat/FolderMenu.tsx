import type { ReactNode } from 'react'
import type { GroupChatFolderInput } from '../../../core/group-chat-contract'
import { Icon } from '../../ui/Icon'
import type { GroupChatProject } from './types'

export function FolderTile({ project, size }: { project: Pick<GroupChatProject, 'icon' | 'background'>; size: number }) {
  return <span className="xm-folder-tile" style={{ width: size, height: size, background: project.background }}><Icon name={project.icon} size={size * .6} /></span>
}

interface FolderMenuProps {
  projects: ReadonlyArray<GroupChatProject>
  /** 选的是哪个。写入时才问放到哪里的不传，也不给“不使用文件夹”。 */
  selected?: GroupChatFolderInput
  onSelect(folder: GroupChatFolderInput): void
  onBrowse(): void
}

function FolderRow({ media, label, hint, checked, onSelect }: { media: ReactNode; label: string; hint?: string; checked?: boolean; onSelect(): void }) {
  return (
    <button type="button" role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked} className="xm-menu-row" onClick={onSelect}>
      <span className="group-chat-folder-media">{media}</span>
      <span className="xm-column-label">{label}</span>
      {checked ? <Icon name="check" size={16} className="xm-menu-check" /> : hint && <span className="xm-menu-hint">{hint}</span>}
    </button>
  )
}

export function FolderMenu({ projects, selected, onSelect, onBrowse }: FolderMenuProps) {
  const isChecked = (kind: GroupChatFolderInput['kind']) => selected && selected.kind === kind
  return (
    <>
      <div className="composer-menu-heading">{selected ? '工作文件夹' : '保存到'}</div>
      <FolderRow media={<Icon name="folder-plus" size={18} />} label="新建文件夹" hint="自动命名" checked={isChecked('new')} onSelect={() => onSelect({ kind: 'new' })} />
      {projects.map((project) => (
        <FolderRow
          key={project.id}
          media={<FolderTile project={project} size={24} />}
          label={project.name}
          checked={selected && selected.kind === 'project' && selected.folderId === project.id}
          onSelect={() => onSelect({ kind: 'project', folderId: project.id })}
        />
      ))}
      <FolderRow media={<Icon name="folder-search" size={18} />} label="选择其他文件夹" onSelect={onBrowse} />
      {selected && (
        <>
          <div className="xm-menu-rule" />
          <FolderRow media={<Icon name="message-circle" size={18} />} label="不使用文件夹" hint="仅提问" checked={isChecked('none')} onSelect={() => onSelect({ kind: 'none' })} />
          <p className="group-chat-folder-note">所选 AI 均可读取该文件夹，采用版本后才会写入。</p>
        </>
      )}
    </>
  )
}
