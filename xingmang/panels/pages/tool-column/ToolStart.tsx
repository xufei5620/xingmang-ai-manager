import { useId, useRef, useState } from 'react'
import { MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ConversationComposer, type ConversationComposerProps } from '../conversation/ConversationComposer'
import { ConversationFrame, type ConversationHeader } from '../conversation/ConversationFrame'
import { DefaultFolderOption, defaultFolderLabel, defaultFolderNote } from '../home/ComposerMenus'
import './tool-column.css'

/** 在哪个已有的项目里新建。 */
export interface StartingProject {
  /** 有同名的，带上上一层文件夹。 */
  name: string
  missing?: boolean
  /** 文件夹用不了时，给这个项目重新指一个。 */
  onChooseFolder?(): void
}

interface ToolStartProps {
  header: Pick<ConversationHeader, 'back' | 'media'>
  /** 给了就在它里面新建，这时 `folderId` 是空的。 */
  project?: StartingProject
  composer: Omit<ConversationComposerProps, 'running' | 'stopping' | 'onStop'>
}

function FolderChooser({ project, folders, folderId, onFolderChange, onBrowseFolder }: Pick<ToolStartProps, 'project'> & Pick<ConversationComposerProps, 'folders' | 'folderId' | 'onFolderChange' | 'onBrowseFolder'>) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const noteId = useId()
  if (!onFolderChange) return null
  const checked = <Icon name="check" size={16} className="xm-menu-check" />
  const isDefault = folderId === null && project === undefined
  const relink = project?.missing ? project.onChooseFolder : undefined
  const choose = (action: () => void) => () => {
    setOpen(false)
    action()
  }
  return (
    <>
      <button ref={anchor} type="button" className="tool-start-folder" title="工作文件夹" aria-describedby={isDefault ? noteId : undefined} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="folder" size={16} /><span>{project?.name ?? folders.find(({ id }) => id === folderId)?.name ?? defaultFolderLabel}</span>{project?.missing && <em>不可用</em>}<Icon name="chevron-down" size={15} />
      </button>
      {isDefault && <small id={noteId} className="tool-start-folder-note">{defaultFolderNote}</small>}
      {open && (
        <Popover compact anchor={anchor} width={288} label="工作文件夹" onClose={() => setOpen(false)}>
          <PopoverCard>
            {project && (relink
              ? <MenuRow icon="folder-search" label="重新选择项目文件夹" onSelect={choose(relink)} />
              : <MenuRow icon="folder" label={project.name} trailing={checked} onSelect={() => setOpen(false)} />)}
            <DefaultFolderOption selected={isDefault} onSelect={choose(() => onFolderChange(null))} />
            {folders.map(({ id, name }) => <MenuRow key={id} icon="folder" label={name} trailing={folderId === id && checked} onSelect={choose(() => onFolderChange(id))} />)}
            <div className="xm-menu-rule" />
            <MenuRow icon="folder-search" label="选择其他文件夹" onSelect={choose(onBrowseFolder)} />
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

/** 直接在这个工具里开始一段新对话：先定好文件夹，写一句就发。文件夹写在中间，输入框里不再写一遍。 */
export function ToolStart({ header, project, composer }: ToolStartProps) {
  const { provider } = composer
  return (
    <ConversationFrame header={{ ...header, title: '新建对话' }} footer={<ConversationComposer {...composer} folderId={null} onFolderChange={undefined} running={false} onStop={() => undefined} />}>
      <div className="tool-start">
        <span className="tool-start-tile"><ProviderLogo name={provider.logo} size={34} onLight /></span>
        <h2>{provider.name}</h2>
        <FolderChooser project={project} folders={composer.folders} folderId={composer.folderId} onFolderChange={composer.onFolderChange} onBrowseFolder={composer.onBrowseFolder} />
      </div>
    </ConversationFrame>
  )
}
