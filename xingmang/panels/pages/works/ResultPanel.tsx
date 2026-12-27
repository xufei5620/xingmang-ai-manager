import { useState, type ReactNode } from 'react'
import { Button, Segmented } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import './works.css'

export interface ResultFile {
  id: string
  name: string
  folder: boolean
  /** 例如“昨天”。 */
  changedLabel?: string
}

type ResultTab = 'preview' | 'files' | 'process'

export interface ResultPanelProps {
  /** 作品的画面，跟 `WorkPage` 里是同一块。没有能预览的东西就不给，不出“预览”。 */
  preview?: ReactNode
  files: ReadonlyArray<ResultFile>
  /** 每一步做了什么。没有就不给。 */
  process?: ReactNode
  /** 已经放进应用中心的，按钮换成“打开应用”。还没做完、放不进去的两个都不给。 */
  onAddToApps?(): void
  onOpenApp?(): void
  onOpenFile(fileId: string): void
  onOpenFolder?(): void
}

/** 对话右边的一块：做出来的东西长什么样、有哪些文件、怎么做的。放在哪、多宽由对话页定。 */
export function ResultPanel({ preview, files, process, onAddToApps, onOpenApp, onOpenFile, onOpenFolder }: ResultPanelProps) {
  const tabs: ReadonlyArray<{ value: ResultTab; label: string }> = [
    ...(preview === undefined ? [] : [{ value: 'preview' as const, label: '预览' }]),
    { value: 'files', label: '文件' },
    ...(process === undefined ? [] : [{ value: 'process' as const, label: '过程' }]),
  ]
  const [chosen, setChosen] = useState<ResultTab>('preview')
  const tab = tabs.find(({ value }) => value === chosen)?.value ?? tabs[0].value
  return (
    <section className="works-result" aria-label="成果">
      <div className="works-result-bar">
        <Segmented label="看什么" options={tabs} value={tab} onChange={(next) => setChosen(next)} />
        <span className="xm-spacer" />
        {tab === 'preview' && onOpenApp && <Button variant="quiet" onClick={onOpenApp}><Icon name="layout-grid" size={16} />打开应用</Button>}
        {tab === 'preview' && !onOpenApp && onAddToApps && <Button variant="quiet" onClick={onAddToApps}><Icon name="layout-grid" size={16} />添加到应用中心</Button>}
        {onOpenFolder && <Button className="works-folder" onClick={onOpenFolder}><Icon name="folder-open" size={16} />打开文件夹</Button>}
      </div>
      {tab === 'preview' && <div className="works-result-preview">{preview}</div>}
      {tab === 'process' && <div className="works-result-list">{process}</div>}
      {tab === 'files' && (
        <div className="works-result-list">
          {files.map(({ id, name, folder, changedLabel }) => (
            <button key={id} type="button" className="xm-menu-row" onClick={() => onOpenFile(id)}><Icon name={folder ? 'folder' : 'file'} size={17} /><span className="xm-nowrap">{name}</span><span className="xm-spacer" />{changedLabel && <small>{changedLabel}</small>}</button>
          ))}
          {files.length === 0 && <p>还没有文件</p>}
        </div>
      )}
    </section>
  )
}
