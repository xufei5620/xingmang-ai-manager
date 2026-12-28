import { useRef, useState } from 'react'
import { MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ConversationComposer, type ConversationComposerProps } from '../conversation/ConversationComposer'
import { ConversationFrame, type ConversationHeader } from '../conversation/ConversationFrame'
import './tool-column.css'

interface ToolStartProps {
  header: Pick<ConversationHeader, 'back' | 'media'>
  composer: Omit<ConversationComposerProps, 'running' | 'stopping' | 'onStop'>
}

const newFolderLabel = '新文件夹'

function FolderChooser({ folders, folderId, onFolderChange, onBrowseFolder }: Pick<ConversationComposerProps, 'folders' | 'folderId' | 'onFolderChange' | 'onBrowseFolder'>) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  if (!onFolderChange) return null
  const checked = <Icon name="check" size={16} className="xm-menu-check" />
  const choose = (action: () => void) => () => {
    setOpen(false)
    action()
  }
  return (
    <>
      <button ref={anchor} type="button" className="tool-start-folder" title="工作文件夹" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={folderId === null ? 'folder-plus' : 'folder'} size={16} /><span>{folders.find(({ id }) => id === folderId)?.name ?? newFolderLabel}</span><Icon name="chevron-down" size={15} />
      </button>
      {open && (
        <Popover compact anchor={anchor} width={264} label="工作文件夹" onClose={() => setOpen(false)}>
          <PopoverCard>
            <MenuRow icon="folder-plus" label={newFolderLabel} trailing={folderId === null && checked} onSelect={choose(() => onFolderChange(null))} />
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
export function ToolStart({ header, composer }: ToolStartProps) {
  const { provider } = composer
  return (
    <ConversationFrame header={{ ...header, title: '新建对话' }} footer={<ConversationComposer {...composer} folderId={null} onFolderChange={undefined} running={false} onStop={() => undefined} />}>
      <div className="tool-start">
        <span className="tool-start-tile"><ProviderLogo name={provider.logo} size={34} onLight /></span>
        <h2>{provider.name}</h2>
        <FolderChooser folders={composer.folders} folderId={composer.folderId} onFolderChange={composer.onFolderChange} onBrowseFolder={composer.onBrowseFolder} />
      </div>
    </ConversationFrame>
  )
}
