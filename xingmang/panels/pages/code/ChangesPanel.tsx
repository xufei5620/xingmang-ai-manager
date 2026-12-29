import { useState } from 'react'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { CodeLines } from './CodeLines'
import type { ChangedFile } from './types'

export type ChangesState =
  | { status: 'loading' }
  | { status: 'failed'; message?: string }
  /** 不是 Git 项目，电脑上没有 Git，或者以管理员身份运行着，看不了改动。 */
  | { status: 'unsupported'; reason: 'no-history' | 'git-missing' | 'elevated' }
  /** truncated：改动的文件太多，没有列全。 */
  | { status: 'ready'; files: ReadonlyArray<ChangedFile & { tooLarge?: boolean; previewLimited?: boolean }>; truncated?: boolean; refreshing?: boolean }

export interface ChangesPanelProps {
  state: ChangesState
  onReload(): void
  /** 会改客户的文件，由外面先问一次再做。不给就没有这个按钮。 */
  onRevert?(fileId: string): void
  onViewedChange(fileId: string, viewed: boolean): void
}

const unsupportedTexts = {
  'no-history': '该文件夹未启用版本记录，无法查看改动',
  'git-missing': '电脑上未安装 Git，无法查看改动',
  elevated: '以管理员身份运行时无法查看改动',
} as const

function PanelNote({ text, onReload }: { text: string; onReload?(): void }) {
  return <div className="code-panel-note" role="status"><span>{text}</span>{onReload && <Button onClick={onReload}><Icon name="refresh-cw" size={16} />重新读取</Button>}</div>
}

/** 改了哪些文件，点一个看改在哪。 */
export function ChangesPanel({ state, onReload, onRevert, onViewedChange }: ChangesPanelProps) {
  const [selectedId, setSelectedId] = useState<string>()
  if (state.status === 'loading') return <PanelNote text="正在读取改动" />
  if (state.status === 'failed') return <PanelNote text={state.message?.trim() || '改动读取失败'} onReload={onReload} />
  if (state.status === 'unsupported') return <PanelNote text={unsupportedTexts[state.reason]} onReload={onReload} />
  const { files } = state
  const selected = files.find(({ id }) => id === selectedId) ?? files[0]
  if (!selected) return <PanelNote text="暂无改动" onReload={onReload} />
  const viewedCount = files.filter(({ viewed }) => viewed).length
  return (
    <div className="code-changes" aria-busy={state.refreshing}>
      <div className="code-changes-files">
        <div role="listbox" aria-label="改动的文件">
          {files.map((file) => (
            <button key={file.id} type="button" role="option" aria-selected={file.id === selected.id} title={file.name} onClick={() => setSelectedId(file.id)}>
              <span className="name">{file.name}</span>{file.viewed && <Icon name="check" size={14} className="viewed" />}
              <span className="xm-spacer" />
              {file.tooLarge || file.previewLimited
                ? <span className="code-change-large">{file.tooLarge ? '过大' : '未预览'}</span>
                : <><span className="added">{file.added > 0 && `+${file.added}`}</span><span className="removed">{file.removed > 0 && `-${file.removed}`}</span></>}
            </button>
          ))}
        </div>
      </div>
      <div className="code-changes-lines" key={selected.id} tabIndex={0} role="group" aria-label={`${selected.name} 的改动`}>
        {selected.notice ? <PanelNote text={selected.notice} /> : <><CodeLines lines={selected.lines} />{selected.truncated && <p className="code-lines-more">内容过多，仅显示前 {selected.lines.length} 行</p>}</>}
      </div>
      <div className="code-changes-actions">
        <span>{state.refreshing ? '正在读取改动' : <>已查看 {viewedCount} / {files.length}{state.truncated && '，未显示全部文件'}</>}</span><span className="xm-spacer" />
        <IconButton icon="refresh-cw" iconSize={16} label="重新读取" disabled={state.refreshing} onClick={onReload} />
        {onRevert && <Button onClick={() => onRevert(selected.id)}>还原此处</Button>}
        <Button onClick={() => onViewedChange(selected.id, !selected.viewed)}><Icon name="check" size={16} />{selected.viewed ? '标为未查看' : '标为已查看'}</Button>
      </div>
    </div>
  )
}
