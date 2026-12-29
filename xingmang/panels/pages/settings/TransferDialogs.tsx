import { useState } from 'react'
import { Button, Segmented } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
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
  | { status: 'exporting'; percent?: number }
  | { status: 'done'; locationLabel: string }
  | { status: 'done'; summary: string }

export interface ExportHandlers {
  /** 存到哪由主进程的保存框让客户选。 */
  onStart(parts: ReadonlyArray<ExportPartId>): void
  onCancel?(): void
  onOpenFolder?(): void
  format?: 'json'
}

interface ExportDialogProps extends ExportHandlers {
  parts: ReadonlyArray<ExportPart>
  state: ExportState
  onClose(): void
}

const partIcons: Readonly<Record<ExportPartId, IconName>> = { settings: 'settings-2', conversations: 'messages-square', works: 'images' }

export function ExportDialog({ parts, state, onStart, onCancel, onOpenFolder, onClose, format }: ExportDialogProps) {
  const [chosen, setChosen] = useState<ReadonlyArray<ExportPartId>>(() => parts.filter(({ selectedByDefault }) => selectedByDefault).map(({ id }) => id))
  if (state.status === 'done') {
    return (
      <SettingsSubdialog label="导出" width={540} top={200} onClose={onClose}>
        <FinishedNote title="导出完成" actions={<>{onOpenFolder && <Button onClick={onOpenFolder}>打开文件夹</Button>}<Button variant="primary" onClick={onClose}>完成</Button></>}>
          {'summary' in state ? state.summary : `已保存到${state.locationLabel}。`}在另一台电脑登录后，选择“从其他电脑导入”。
        </FinishedNote>
      </SettingsSubdialog>
    )
  }
  const exporting = state.status === 'exporting'
  return (
    <SettingsSubdialog
      label="导出"
      width={540}
      top={200}
      onClose={exporting ? undefined : onClose}
      footer={exporting
        ? <><span className="xm-spacer settings-faint" role="status">正在导出{state.percent !== undefined && ` ${state.percent}%`}</span>{onCancel && <Button onClick={onCancel}>取消</Button>}</>
        : <><Button variant="quiet" onClick={onClose}>取消</Button><span className="xm-spacer" /><Button variant="primary" disabled={chosen.length === 0} onClick={(event) => { if (!isRepeatedClick(event)) onStart(chosen) }}>选择位置并导出</Button></>}
    >
      <h2>导出设置和对话记录</h2>
      <div className="settings-card settings-transfer-card">
        {parts.map(({ id, label, detail, sizeLabel }) => (
          <CheckRow key={id} icon={partIcons[id]} label={label} description={detail} trailing={sizeLabel ?? ''} disabled={exporting} checked={chosen.includes(id)} onChange={(checked) => setChosen(checked ? [...chosen, id] : chosen.filter((part) => part !== id))} />
        ))}
      </div>
      <p className="settings-transfer-note"><Icon name="shield-check" size={17} />{format === 'json' ? '导出为 JSON 文件，不含附件、账号密码或密钥。' : 'API Key 与密码不会导出'}</p>
      {format === 'json' && chosen.includes('conversations') && (
        <p className="settings-transfer-note" role="status">文件中有对话正文，可能包含个人信息，请妥善保管。</p>
      )}
      {exporting && state.percent !== undefined && <div className="settings-transfer-progress"><ProgressBar percent={state.percent} label="导出进度" /></div>}
      {state.status === 'choosing' && <FailureLine message={state.failure} />}
    </SettingsSubdialog>
  )
}

export type ImportSettingsChoice = 'keep' | 'replace'

interface FolderPreview {
  name: string
  sourceLabel: string
  /** 里面有什么，一样一行。 */
  contents: ReadonlyArray<{ label: string; detail: string }>
  hasSettings: boolean
}

export interface TransferContents {
  readonly settings: readonly string[]
  readonly conversations: number
  readonly excluded: readonly string[]
}

export type ImportPreview = FolderPreview | TransferContents

export function canImport(preview: ImportPreview, choice: ImportSettingsChoice): boolean {
  return !('settings' in preview) || preview.conversations > 0 || (preview.settings.length > 0 && choice === 'replace')
}

export type ImportState =
  | { status: 'empty'; failure?: string }
  | { status: 'reading' }
  | { status: 'ready'; preview: ImportPreview; failure?: string }
  | { status: 'importing'; percent?: number; preview: ImportPreview }
  | { status: 'done'; summary: string; hasConversations?: boolean }

export interface ImportHandlers {
  onChoose(): void
  onDropFile?(file: File): void
  onImport(settings: ImportSettingsChoice): void
  onViewConversations?(): void
}

interface ImportDialogProps extends ImportHandlers {
  state: ImportState
  onClose(): void
}

function TransferRows({ preview }: { preview: TransferContents }) {
  return (
    <>
      {preview.conversations > 0 && (
        <SettingsRow title={`${preview.conversations} 段对话`} description="只追加文字副本，重复的会跳过，不覆盖本机对话。副本仅供查看，不能接着执行工具。" />
      )}
      {preview.settings.length > 0 && <SettingsRow title="选择使用导入的设置后，将替换以下项目" description={preview.settings.join('、')} />}
      {preview.excluded.length > 0 && <SettingsRow title="不会导入" description={preview.excluded.join('、')} />}
    </>
  )
}

export function ImportDialog({ state, onChoose, onDropFile, onImport, onViewConversations, onClose }: ImportDialogProps) {
  // 新选择即使很快返回、跳过了「正在读取」那一帧，也绝不能沿用上一次允许替换的决定。
  const [replaceFor, setReplaceFor] = useState<ImportPreview>()
  const [dragging, setDragging] = useState(false)
  function choose() {
    setReplaceFor(undefined)
    onChoose()
  }
  if (state.status === 'done') {
    return (
      <SettingsSubdialog label="导入" width={540} top={200} onClose={onClose}>
        <FinishedNote title="导入完成" actions={<>{state.hasConversations !== false && onViewConversations && <Button onClick={onViewConversations}>查看对话</Button>}<Button variant="primary" onClick={onClose}>完成</Button></>}>{state.summary}</FinishedNote>
      </SettingsSubdialog>
    )
  }
  if (state.status === 'ready' || state.status === 'importing') {
    const importing = state.status === 'importing'
    const { preview } = state
    const settingsChoice = replaceFor === preview ? 'replace' : 'keep'
    const hasSettings = 'settings' in preview ? preview.settings.length > 0 : preview.hasSettings
    const allowed = canImport(preview, settingsChoice)
    return (
      <SettingsSubdialog
        label="导入"
        width={540}
        top={'settings' in preview ? 100 : 200}
        onClose={importing ? undefined : onClose}
        footer={importing
          ? <span className="settings-faint" role="status">正在导入{state.percent !== undefined && ` ${state.percent}%`}</span>
          : <><Button variant="quiet" onClick={onClose}>取消</Button><span className="xm-spacer" /><Button variant="primary" disabled={!allowed} onClick={(event) => { if (!isRepeatedClick(event)) onImport(settingsChoice) }}>导入</Button></>}
      >
        <h2>从其他电脑导入</h2>
        <div className="settings-import-source">
          <IconTile icon="package" />
          {'settings' in preview
            ? <div><b>导入预览</b><small>请核对以下内容，只导入可信的文件。</small></div>
            : <div><b>{preview.name}</b><small>{preview.sourceLabel}</small></div>}
          <Button variant="quiet" disabled={importing} onClick={choose}>更换</Button>
        </div>
        <div className="settings-card settings-import-contents">
          {'settings' in preview ? <TransferRows preview={preview} /> : preview.contents.map(({ label, detail }) => <SettingsRow key={label} title={label}><span className="settings-value small">{detail}</span></SettingsRow>)}
          {hasSettings && (
            <SettingsRow title="设置">
              <fieldset disabled={importing} style={{ display: 'contents' }}>
                <Segmented<ImportSettingsChoice> label="设置" options={[{ value: 'keep', label: '保留本机' }, { value: 'replace', label: '使用导入的' }]} value={settingsChoice} onChange={(choice) => setReplaceFor(choice === 'replace' ? preview : undefined)} />
              </fieldset>
            </SettingsRow>
          )}
        </div>
        {!allowed && <p className="settings-transfer-note" role="status">{hasSettings ? '保留本机设置后，没有其他内容可导入。' : '没有新设置或对话可以导入，请更换文件。'}</p>}
        {importing && state.percent !== undefined && <div className="settings-transfer-progress"><ProgressBar percent={state.percent} label="导入进度" /></div>}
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
        onClick={choose}
        onDragOver={onDropFile && ((event) => {
          event.preventDefault()
          setDragging(true)
        })}
        onDragLeave={onDropFile && (() => setDragging(false))}
        onDrop={onDropFile && ((event) => {
          event.preventDefault()
          setDragging(false)
          const file = event.dataTransfer.files[0]
          if (file) onDropFile(file)
        })}
      >
        <Icon name="package-open" size={34} />
        <b>{state.status === 'reading' ? '正在读取' : onDropFile ? '选择导出的文件夹' : '选择迁移文件'}</b>
        <span>{onDropFile ? '也可拖入此处' : '支持星芒 AI 导出的 JSON 文件，含经典版 0.2.27'}</span>
      </button>
      {state.status === 'empty' && <FailureLine message={state.failure} />}
    </SettingsSubdialog>
  )
}
