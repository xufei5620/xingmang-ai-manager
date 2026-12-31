import { useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { OpenFeatures } from '../../app/features'
import { classNames } from '../../ui/class-names'
import { ContextRing } from '../../ui/ContextRing'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { useFileDrop, type DroppedFiles } from '../../ui/use-file-drop'
import { AddMenu, ContextMenu, EffortMenu, hasAddMenuEntries, ModelMenu, PermissionMenu, ProviderMenu, VoiceMenu, type AddMenuActions, type AddMenuOptions } from './ComposerMenus'
import { MissingNotice, type MissingExtras } from './MissingNotice'
import { buildComposerChips, findSendBlock, formatContextSize, resolveComposer, type ComposerChip, type ResolvedComposer } from './composer-state'
import type { ComposerAttachment, ComposerProvider, ComposerSelection, VoiceInputState } from './types'

export interface ComposerActions extends AddMenuActions {
  onTextChange(text: string): void
  onProviderChange(id: string): void
  onSelectionChange(change: Partial<ComposerSelection>): void
  onSend(): void
  onReloadModels?(): Promise<void>
  onOpenNetworkSettings?(): void
  onRemoveAttachment(id: string): void
  /** 粘贴的是图片或文件。内容由主程序去剪贴板取；还不能加附件时不给。 */
  onPasteFiles?(): void
  /** 从文件夹、桌面拖进来的，落在页面哪儿都算。 */
  onDropFiles?(dropped: DroppedFiles): void
  /** 打开选好的工作文件夹看看。不给就没有这个按钮。 */
  onOpenFolder?(id: string): void
  onCompact?(): void
  onTeamworkChange(enabled: boolean): void
  onVoiceDownload(): void
  onVoiceCancelDownload(): void
  onVoiceStart(): void
  onVoiceFinish(keepText: boolean): void
  onMicrophoneSettings(): void
}

export interface ComposerProps extends ComposerActions, AddMenuOptions {
  /** 技能、电脑操控、灵感、语音输入和多 AI 分工，没在里面的不显示。只管入口：已经选上的照样显示，因为它会发出去。 */
  openFeatures: OpenFeatures
  /** 首页的雪要落在输入框上沿，得知道它在哪。 */
  containerRef?: RefObject<HTMLDivElement | null>
  text: string
  providers: ReadonlyArray<ComposerProvider>
  providerId: string
  selection: ComposerSelection
  attachments: ReadonlyArray<ComposerAttachment>
  teamworkEnabled: boolean
  voice: VoiceInputState
  /** 这段字以前带着、现在没有了的附件、技能和文件夹。 */
  missing?: MissingExtras
  /** AI 名单还没读到、正在建对话这类，现在一律不能发送的原因。 */
  sendBlockedBy?: string
  /** 这家还没装，底边那一条已经写了、还带「安装」：输入框里不用再说一遍。 */
  installShownBelow?: boolean
  /** 工具还在装、型号和权限都还没有：照样能发送，由主程序先收着，装好再发。 */
  sendsWhenReady?: boolean
  /** 输入框底边的一条，例如默认工具装到哪了。 */
  footer?: ReactNode
  /** 带着示例数据时的一句，例如“示例数据，3 个文件”。 */
  sample?: { label: string; onRemove(): void }
}

type ComposerMenu = 'add' | 'permission' | 'provider' | 'model' | 'effort' | 'context' | 'voice'

const nothingResolved: ResolvedComposer = { model: undefined, efforts: [], effort: undefined, permission: undefined }
const menuWidths: Readonly<Record<ComposerMenu, number>> = { add: 288, permission: 396, provider: 288, model: 372, effort: 350, context: 316, voice: 300 }
const menuLabels: Readonly<Record<ComposerMenu, string>> = { add: '添加内容', permission: '权限', provider: '切换 AI', model: '模型', effort: '思考强度', context: '上下文窗口', voice: '语音输入' }

/** 剪贴板里有字就照常粘贴字：从表格里复制时，字和图片会一起在里面。 */
export function pasteFiles(event: Pick<ClipboardEvent<HTMLElement>, 'clipboardData' | 'preventDefault'>, onPasteFiles: (() => void) | undefined): void {
  const { types } = event.clipboardData
  if (!onPasteFiles || !types.includes('Files') || types.includes('text/plain')) return
  event.preventDefault()
  onPasteFiles()
}

function Listening({ elapsedSeconds, onFinish }: { elapsedSeconds: number; onFinish(keepText: boolean): void }) {
  const minutes = Math.floor(elapsedSeconds / 60)
  return (
    <span className="composer-listening" role="status" aria-label="正在听写">
      <span className="composer-listening-bars"><i /><i /><i /><i /><i /></span>
      <time>{minutes}:{String(elapsedSeconds % 60).padStart(2, '0')}</time>
      <button type="button" title="取消，Esc" aria-label="取消听写" onClick={() => onFinish(false)}><Icon name="x" size={16} /></button>
      <button type="button" className="done" title="完成" aria-label="完成听写" onClick={() => onFinish(true)}><Icon name="check" size={16} /></button>
    </span>
  )
}

export function ComposerNotice({ notice, blocked, onReloadModels, onOpenNetworkSettings }: Pick<ComposerActions, 'onReloadModels' | 'onOpenNetworkSettings'> & { notice: string; blocked: boolean }) {
  const [reading, setReading] = useState(false)
  async function reload() {
    if (!onReloadModels || reading) return
    setReading(true)
    try {
      await onReloadModels()
    } finally {
      setReading(false)
    }
  }
  return (
    <div className={classNames('composer-notice', blocked && 'blocked')} role="status">
      <Icon name="info" size={15} /><span>{notice}</span>
      {onOpenNetworkSettings && <Button variant="quiet" small onClick={onOpenNetworkSettings}>网络设置</Button>}
      {onReloadModels && <Button variant="quiet" small disabled={reading} onClick={() => void reload()}>{reading ? '正在读取' : '重新读取'}</Button>}
    </div>
  )
}

export function Composer(props: ComposerProps) {
  const [menu, setMenu] = useState<ComposerMenu | null>(null)
  const ownContainer = useRef<HTMLDivElement>(null)
  const container = props.containerRef ?? ownContainer
  const dropping = useFileDrop(container, props.onDropFiles)
  const anchor = useRef<HTMLButtonElement>(null)
  const provider = props.providers.find(({ id }) => id === props.providerId)
  const { model, efforts, effort, permission } = provider ? resolveComposer(provider, props.selection) : nothingResolved
  const { openFeatures, voice, onUpload, onFolderChange, onOpenFolder, onCompact } = props
  const chips = buildComposerChips({ ...props, planMode: Boolean(props.selection.planMode) })
  const sendBlock = props.sendBlockedBy ?? (props.sendsWhenReady ? undefined : findSendBlock(provider, props.selection, props.attachments))
  const ready = props.text.trim().length > 0 && sendBlock === undefined
  const effortNotice = provider && efforts.length > 0 && !effort ? `思考强度未选择，将使用 ${provider.name} 的默认设置` : undefined
  const shownBlock = props.installShownBelow ? undefined : sendBlock
  const notice = shownBlock ?? props.selection.notice ?? effortNotice
  const providerLabel = provider ? `切换 AI，当前：${provider.name}` : '选择 AI'
  const prompt = provider ? `向 ${provider.name} 描述你的任务` : '描述你的任务'

  function trigger(name: ComposerMenu) {
    return {
      type: 'button' as const,
      title: menuLabels[name],
      'aria-haspopup': 'menu' as const,
      'aria-expanded': menu === name,
      ref: menu === name ? anchor : undefined,
      onClick: () => setMenu((current) => current === name ? null : name),
    }
  }

  function choose(change: Partial<ComposerSelection>, keepOpen = false) {
    props.onSelectionChange(change)
    if (!keepOpen) setMenu(null)
  }

  function act(action: () => void) {
    setMenu(null)
    action()
  }

  function removeChip({ id, remove }: ComposerChip) {
    if (remove === 'folder') props.onFolderChange?.(null)
    else if (remove === 'attachment') props.onRemoveAttachment(id)
    else if (remove === 'skill') props.onSkillToggle(id)
    else if (remove === 'plan-mode') props.onSelectionChange({ planMode: false })
    else props.onDesktopControl()
  }

  function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 用输入法选字时也会按回车，那一下不能当成发送。
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || !ready) return
    event.preventDefault()
    props.onSend()
  }

  return (
    <div className="composer" ref={container} data-dropping={dropping || undefined}>
      {(chips.length > 0 || props.sample) && (
        <div className="composer-attachments">
          {props.sample && (
            <span>
              <Icon name="flask-conical" size={15} />
              <span className="xm-nowrap">{props.sample.label}</span>
              <button type="button" title="移除" aria-label={`移除 ${props.sample.label}`} onClick={props.sample.onRemove}><Icon name="x" size={13} /></button>
            </span>
          )}
          {chips.map((chip) => (
            <span key={chip.key}>
              <Icon name={chip.icon} size={15} />
              <span className="xm-nowrap">{chip.label}</span>
              {chip.problem !== undefined && <em>{chip.problem}</em>}
              {chip.remove === 'folder' && onOpenFolder && <button type="button" title="打开文件夹" aria-label="打开文件夹" onClick={() => onOpenFolder(chip.id)}><Icon name="folder-open" size={14} /></button>}
              <button type="button" title="移除" aria-label={`移除 ${chip.label}`} onClick={() => removeChip(chip)}><Icon name="x" size={13} /></button>
            </span>
          ))}
          {provider?.imageNotice && !sendBlock && props.attachments.some(({ image }) => image) && <small>{provider.imageNotice}</small>}
        </div>
      )}
      <div className="composer-input">
        <textarea
          value={props.text}
          placeholder={prompt}
          aria-label={prompt}
          onChange={(event) => props.onTextChange(event.target.value)}
          onKeyDown={sendOnEnter}
          onPaste={(event) => pasteFiles(event, props.onPasteFiles)}
        />
      </div>
      <MissingNotice missing={props.missing} />
      {notice && <ComposerNotice notice={notice} blocked={shownBlock !== undefined} onReloadModels={props.onReloadModels} onOpenNetworkSettings={props.onOpenNetworkSettings} />}
      <div className="composer-toolbar">
        {hasAddMenuEntries({ openFeatures, onUpload, onFolderChange, planModeLabel: provider?.planModeLabel }) && <button {...trigger('add')} className="composer-add" aria-label="添加内容"><Icon name="plus" size={20} /></button>}
        {provider && provider.permissions.length > 0 && (
          <button {...trigger('permission')} className={classNames('composer-permission', (!permission || permission.risky) && 'risky')}>
            <Icon name={permission?.icon ?? 'hand'} size={17} />{permission?.name ?? '选择权限'}<Icon name="chevron-down" size={14} />
          </button>
        )}
        <span className="xm-spacer" />
        <span className="composer-model-bar">
          <button {...trigger('provider')} className="provider" title={providerLabel} aria-label={providerLabel}>
            {provider ? <ProviderLogo name={provider.logo} /> : '选择 AI'}<Icon name="chevron-down" size={14} />
          </button>
          {provider && provider.models.length > 0 && (
            <button {...trigger('model')} className="model">
              <span>{model?.name ?? '选择模型'}</span>{props.selection.fast && <Icon name="zap" size={14} className="fast" />}<Icon name="chevron-down" size={14} />
            </button>
          )}
          {efforts.length > 0 && <button {...trigger('effort')}>{effort?.name ?? '思考强度'}<Icon name="chevron-down" size={14} /></button>}
          {model && (
            <button {...trigger('context')} className="context">
              <ContextRing usedPercent={props.selection.usedPercent} />
              {model.contextThousands !== undefined && <span className="xm-number">{formatContextSize(model.contextThousands)}</span>}
            </button>
          )}
        </span>
        {voice.status === 'listening'
          ? <Listening elapsedSeconds={voice.elapsedSeconds} onFinish={props.onVoiceFinish} />
          : openFeatures.has('voice') && <IconButton {...trigger('voice')} icon="mic" iconSize={19} label="语音输入" onClick={voice.status === 'ready' ? props.onVoiceStart : trigger('voice').onClick} />}
        <button type="button" className="composer-send" title={sendBlock ?? '开始'} aria-label="开始" disabled={!ready} onClick={props.onSend}><Icon name="arrow-up" size={20} /></button>
      </div>
      {props.footer}
      {menu && (
        <Popover key={menu} compact anchor={anchor} boundary={container} width={menuWidths[menu]} label={menuLabels[menu]} onClose={() => setMenu(null)}>
          <PopoverCard>
            {menu === 'provider' && (
              <ProviderMenu
                providers={props.providers}
                selectedId={provider?.id}
                teamwork={openFeatures.has('teamwork') ? { enabled: props.teamworkEnabled, onChange: props.onTeamworkChange } : undefined}
                onSelect={(id) => act(() => props.onProviderChange(id))}
              />
            )}
            {menu === 'model' && provider && <ModelMenu provider={provider} selection={props.selection} onChange={(change) => choose(change, change.fast !== undefined)} />}
            {menu === 'effort' && provider && <EffortMenu provider={provider} selection={props.selection} onChange={(change) => choose(change, true)} />}
            {menu === 'permission' && provider && <PermissionMenu provider={provider} selection={props.selection} teamworkEnabled={props.teamworkEnabled} onChange={(change) => choose(change)} />}
            {menu === 'context' && <ContextMenu contextThousands={model?.contextThousands} usedPercent={props.selection.usedPercent} onCompact={onCompact && (() => act(onCompact))} />}
            {menu === 'add' && (
              <AddMenu
                openFeatures={openFeatures}
                acceptsImages={model?.acceptsImages ?? true}
                modelName={model?.name ?? ''}
                folders={props.folders}
                folderId={props.folderId}
                skills={props.skills}
                chosenSkillIds={props.chosenSkillIds}
                skillMenu={props.skillMenu}
                desktopControl={props.desktopControl}
                planMode={provider?.planModeLabel === undefined ? undefined : { label: provider.planModeLabel, enabled: Boolean(props.selection.planMode), onChange: (planMode) => props.onSelectionChange({ planMode }) }}
                onUpload={onUpload && (() => act(onUpload))}
                onFolderChange={onFolderChange && ((id) => act(() => onFolderChange(id)))}
                onBrowseFolder={() => act(props.onBrowseFolder)}
                onSkillToggle={props.onSkillToggle}
                onDesktopControl={() => act(props.onDesktopControl)}
                onInspiration={() => act(props.onInspiration)}
              />
            )}
            {menu === 'voice' && <VoiceMenu voice={voice} onDownload={props.onVoiceDownload} onCancelDownload={props.onVoiceCancelDownload} onOpenSystemSettings={() => act(props.onMicrophoneSettings)} />}
          </PopoverCard>
        </Popover>
      )}
    </div>
  )
}
