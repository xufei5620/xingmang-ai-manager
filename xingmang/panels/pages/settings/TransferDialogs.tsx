import { useState } from 'react'
import { Button, Segmented } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { SettingsRow } from './SettingsLayout'
import { CheckRow, FailureLine, FinishedNote, IconTile, ProgressBar } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'

export type ExportPartId = 'settings' | 'conversations' | 'works'

export interface ExportPart {
  id: ExportPartId
  label: string
  detail: string
  sizeLabel?: string
  selectedByDefault?: boolean
}

export type ExportState =
  | { status: 'choosing'; failure?: string }
  | { status: 'exporting'; percent: number }
  | { status: 'done'; locationLabel: string }

export interface ExportHandlers {
  /** 存到哪由主进程的保存框让客户选。 */
  onStart(parts: ReadonlyArray<ExportPartId>): void
  onCancel(): void
  onOpenFolder(): void
}

interface ExportDialogProps extends ExportHandlers {
  parts: ReadonlyArray<ExportPart>
  state: ExportState
  onClose(): void
}

const partIcons: Readonly<Record<ExportPartId, IconName>> = { settings: 'settings-2', conversations: 'messages-square', works: 'images' }

export function ExportDialog({ parts, state, onStart, onCancel, onOpenFolder, onClose }: ExportDialogProps) {
  const [chosen, setChosen] = useState<ReadonlyArray<ExportPartId>>(() => parts.filter(({ selectedByDefault }) => selectedByDefault).map(({ id }) => id))
  if (state.status === 'done') {
    return (
      <SettingsSubdialog label="导出" width={540} top={200} onClose={onClose}>
        <FinishedNote title="导出完成" actions={<><Button onClick={onOpenFolder}>打开文件夹</Button><Button variant="primary" onClick={onClose}>完成</Button></>}>已保存到{state.locationLabel}。在另一台电脑登录后，选择“从其他电脑导入”。</FinishedNote>
      </SettingsSubdialog>
    )
  }
  const exporting = state.status === 'exporting'
  return (
    <SettingsSubdialog
      label="导出"
      width={540}
      top={200}
      onClose={onClose}
      footer={exporting
        ? <><span className="xm-spacer settings-faint" role="status">正在导出 {state.percent}%</span><Button onClick={onCancel}>取消</Button></>
        : <><Button variant="quiet" onClick={onClose}>取消</Button><span className="xm-spacer" /><Button variant="primary" disabled={chosen.length === 0} onClick={() => onStart(chosen)}>选择位置并导出</Button></>}
    >
      <h2>导出设置和对话记录</h2>
      <div className="settings-card settings-transfer-card">
        {parts.map(({ id, label, detail, sizeLabel }) => (
          <CheckRow key={id} icon={partIcons[id]} label={label} description={detail} trailing={sizeLabel ?? ''} disabled={exporting} checked={chosen.includes(id)} onChange={(checked) => setChosen(checked ? [...chosen, id] : chosen.filter((part) => part !== id))} />
        ))}
      </div>
      <p className="settings-transfer-note"><Icon name="shield-check" size={17} />API Key 与密码不会导出</p>
      {exporting && <div className="settings-transfer-progress"><ProgressBar percent={state.percent} label="导出进度" /></div>}
      {state.status === 'choosing' && <FailureLine message={state.failure} />}
    </SettingsSubdialog>
  )
}

export type ImportSettingsChoice = 'keep' | 'replace'

export interface ImportPreview {
  name: string
  sourceLabel: string
  /** 里面有什么，一样一行。 */
  contents: ReadonlyArray<{ label: string; detail: string }>
  hasSettings: boolean
}

export type ImportState =
  | { status: 'empty'; failure?: string }
  | { status: 'reading' }
  | { status: 'ready'; preview: ImportPreview; failure?: string }
  | { status: 'importing'; percent: number; preview: ImportPreview }
  | { status: 'done'; summary: string }

export interface ImportHandlers {
  onChoose(): void
  onDropFile(file: File): void
  onImport(settings: ImportSettingsChoice): void
  onViewConversations(): void
}

interface ImportDialogProps extends ImportHandlers {
  state: ImportState
  onClose(): void
}

export function ImportDialog({ state, onChoose, onDropFile, onImport, onViewConversations, onClose }: ImportDialogProps) {
  const [settingsChoice, setSettingsChoice] = useState<ImportSettingsChoice>('keep')
  const [dragging, setDragging] = useState(false)
  if (state.status === 'done') {
    return (
      <SettingsSubdialog label="导入" width={540} top={200} onClose={onClose}>
        <FinishedNote title="导入完成" actions={<><Button onClick={onViewConversations}>查看对话</Button><Button variant="primary" onClick={onClose}>完成</Button></>}>{state.summary}</FinishedNote>
      </SettingsSubdialog>
    )
  }
  if (state.status === 'ready' || state.status === 'importing') {
    const importing = state.status === 'importing'
    const { preview } = state
    return (
      <SettingsSubdialog
        label="导入"
        width={540}
        top={200}
        onClose={onClose}
        footer={importing
          ? <span className="settings-faint" role="status">正在导入 {state.percent}%</span>
          : <><Button variant="quiet" onClick={onClose}>取消</Button><span className="xm-spacer" /><Button variant="primary" onClick={() => onImport(settingsChoice)}>导入</Button></>}
      >
        <h2>从其他电脑导入</h2>
        <div className="settings-import-source">
          <IconTile icon="package" />
          <div><b>{preview.name}</b><small>{preview.sourceLabel}</small></div>
          <Button variant="quiet" disabled={importing} onClick={onChoose}>更换</Button>
        </div>
        <div className="settings-card settings-import-contents">
          {preview.contents.map(({ label, detail }) => <SettingsRow key={label} title={label}><span className="settings-value small">{detail}</span></SettingsRow>)}
          {preview.hasSettings && (
            <SettingsRow title="设置">
              <Segmented<ImportSettingsChoice> label="设置" options={[{ value: 'keep', label: '保留本机' }, { value: 'replace', label: '使用导入的' }]} value={settingsChoice} onChange={setSettingsChoice} />
            </SettingsRow>
          )}
        </div>
        {importing && <div className="settings-transfer-progress"><ProgressBar percent={state.percent} label="导入进度" /></div>}
        {state.status === 'ready' && <FailureLine message={state.failure} />}
      </SettingsSubdialog>
    )
  }
  return (
    <SettingsSubdialog label="导入" width={540} top={200} onClose={onClose}>
      <h2>从其他电脑导入</h2>
      <button
        type="button"
        data-autofocus
        className={dragging ? 'settings-import-drop dragging' : 'settings-import-drop'}
        disabled={state.status === 'reading'}
        onClick={onChoose}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          const file = event.dataTransfer.files[0]
          if (file) onDropFile(file)
        }}
      >
        <Icon name="package-open" size={34} />
        <b>{state.status === 'reading' ? '正在读取' : '选择导出的文件夹'}</b>
        <span>也可拖入此处</span>
      </button>
      {state.status === 'empty' && <FailureLine message={state.failure} />}
    </SettingsSubdialog>
  )
}
