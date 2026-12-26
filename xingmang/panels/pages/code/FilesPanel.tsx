import { useState } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { CodeLines } from './CodeLines'
import type { FilePreview, ProjectEntry, ProjectFile, ProjectFileKind, ProjectFolder } from './types'

export interface FilesPanelProps {
  entries: ReadonlyArray<ProjectEntry>
  selectedId?: string
  preview: FilePreview
  /** 文件太多、只列了一部分时说明一句。 */
  notice?: string
  onSelect(file: ProjectFile): void
  onAddToConversation?(file: ProjectFile): void
  onOpenExternally(file: ProjectFile): void
}

const icons: Readonly<Record<ProjectFileKind, IconName>> = { code: 'file-code', text: 'file-text', table: 'table-2', image: 'image' }

function isFolder(entry: ProjectEntry): entry is ProjectFolder {
  return 'files' in entry
}

/** 只认标题、列表和普通段落，够看清一份说明。 */
function MarkdownPreview({ text }: { text: string }) {
  return (
    <div className="code-markdown">
      {text.split('\n').map((line, index) => {
        if (line.startsWith('## ')) return <h3 key={index}>{line.slice(3)}</h3>
        if (line.startsWith('# ')) return <h2 key={index}>{line.slice(2)}</h2>
        const item = /^(-|\d+\.) (.*)$/.exec(line)
        if (item) return <div key={index} className="item"><i>{item[1] === '-' ? '·' : item[1]}</i><span>{item[2]}</span></div>
        return line ? <p key={index}>{line}</p> : null
      })}
    </div>
  )
}

function Preview({ file, preview, onOpen }: { file: ProjectFile; preview: FilePreview; onOpen(): void }) {
  if (preview.kind === 'loading') return <div className="code-panel-note" role="status">正在读取文件</div>
  if (preview.kind === 'code') return <CodeLines lines={preview.lines} />
  if (preview.kind === 'markdown') return <MarkdownPreview text={preview.text} />
  if (preview.kind === 'image') return <div className="code-image"><img src={preview.url} alt={file.name} /></div>
  return <div className="code-file-external"><Icon name={icons[file.kind]} size={34} /><b>{file.name}</b><Button onClick={onOpen}>用默认应用打开</Button></div>
}

export function FilesPanel({ entries, selectedId, preview, notice, onSelect, onAddToConversation, onOpenExternally }: FilesPanelProps) {
  const [folded, setFolded] = useState<Readonly<Record<string, boolean>>>({})
  const files = entries.flatMap((entry) => isFolder(entry) ? entry.files : [entry])
  const selected = files.find(({ id }) => id === selectedId)
  if (entries.length === 0) return <div className="code-panel-note" role="status">文件夹为空</div>

  function row(file: ProjectFile, nested: boolean) {
    return (
      <button key={file.id} type="button" className={classNames('code-file', nested && 'nested')} aria-current={file.id === selectedId || undefined} title={file.name} onClick={() => onSelect(file)}>
        <Icon name={icons[file.kind]} size={15} /><span>{file.name}</span>{file.changed && <i title="已修改" />}
      </button>
    )
  }

  return (
    <div className="code-files">
      <div className="code-files-list">
        <ScrollArea>
          {entries.map((entry) => {
            if (!isFolder(entry)) return row(entry, false)
            const open = folded[entry.id] ?? entry.files.some(({ changed }) => changed)
            return (
              <div key={entry.id}>
                <button type="button" className="code-file" aria-expanded={open} title={entry.name} onClick={() => setFolded({ ...folded, [entry.id]: !open })}><Icon name="chevron-right" size={14} className="xm-fold-arrow" /><span>{entry.name}</span></button>
                {open && entry.files.map((file) => row(file, true))}
              </div>
            )
          })}
          {notice && <p className="code-files-notice">{notice}</p>}
        </ScrollArea>
      </div>
      <div className="code-file-view">
        {selected && (
          <>
            <div className="code-file-title">
              <b title={selected.name}>{selected.name}</b>
              {onAddToConversation && <IconButton icon="message-circle-plus" iconSize={16} label="添加到对话" onClick={() => onAddToConversation(selected)} />}
              <IconButton icon="external-link" iconSize={16} label="用默认应用打开" onClick={() => onOpenExternally(selected)} />
            </div>
            <div className="code-file-content" key={selected.id} tabIndex={0} role="group" aria-label={`${selected.name} 的内容`}><Preview file={selected} preview={preview} onOpen={() => onOpenExternally(selected)} /></div>
          </>
        )}
      </div>
    </div>
  )
}
