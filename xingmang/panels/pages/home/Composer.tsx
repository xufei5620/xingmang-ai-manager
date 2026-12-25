import { useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { classNames } from '../../ui/class-names'
import { ContextRing } from '../../ui/ContextRing'
import { IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { AddMenu, ContextMenu, EffortMenu, ModelMenu, PermissionMenu, ProviderMenu, VoiceMenu, type AddMenuActions, type AddMenuOptions } from './ComposerMenus'
import { buildComposerChips, formatContextSize, resolveComposer, type ComposerChip } from './composer-state'
import type { ComposerAttachment, ComposerProvider, ComposerSelection, VoiceInputState } from './types'

export interface ComposerActions extends AddMenuActions {
  onTextChange(text: string): void
  onProviderChange(id: string): void
  onSelectionChange(change: Partial<ComposerSelection>): void
  onSend(): void
  onRemoveAttachment(id: string): void
  onCompact(): void
  onTeamworkChange(enabled: boolean): void
  onVoiceDownload(): void
  onVoiceCancelDownload(): void
  onVoiceStart(): void
  onVoiceFinish(keepText: boolean): void
  onMicrophoneSettings(): void
}

export interface ComposerProps extends ComposerActions, AddMenuOptions {
  /** 首页的雪要落在输入框上沿，得知道它在哪。 */
  containerRef?: RefObject<HTMLDivElement | null>
  text: string
  providers: ReadonlyArray<ComposerProvider>
  providerId: string
  selection: ComposerSelection
  attachments: ReadonlyArray<ComposerAttachment>
  teamworkEnabled: boolean
  voice: VoiceInputState
}

type ComposerMenu = 'add' | 'permission' | 'provider' | 'model' | 'effort' | 'context' | 'voice'

const menuWidths: Readonly<Record<ComposerMenu, number>> = { add: 288, permission: 396, provider: 288, model: 372, effort: 350, context: 316, voice: 300 }
const menuLabels: Readonly<Record<ComposerMenu, string>> = { add: '添加内容', permission: '权限', provider: '切换 AI', model: '模型', effort: '思考强度', context: '上下文窗口', voice: '语音输入' }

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

export function Composer(props: ComposerProps) {
  const [menu, setMenu] = useState<ComposerMenu | null>(null)
  const ownContainer = useRef<HTMLDivElement>(null)
  const container = props.containerRef ?? ownContainer
  const anchor = useRef<HTMLButtonElement>(null)
  const provider = props.providers.find(({ id }) => id === props.providerId) ?? props.providers[0]
  if (!provider) return null
  const { model, efforts, effort, permission } = resolveComposer(provider, props.selection)
  const { voice } = props
  const chips = buildComposerChips({ ...props, planMode: provider.planModeLabel !== undefined && Boolean(props.selection.planMode) })
  const ready = props.text.trim().length > 0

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
    if (remove === 'folder') props.onFolderChange(null)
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
    <div className="composer" ref={container}>
      {chips.length > 0 && (
        <div className="composer-attachments">
          {chips.map((chip) => (
            <span key={chip.key}>
              <Icon name={chip.icon} size={15} />
              <span className="xm-nowrap">{chip.label}</span>
              <button type="button" title="移除" aria-label={`移除 ${chip.label}`} onClick={() => removeChip(chip)}><Icon name="x" size={13} /></button>
            </span>
          ))}
          {provider.imageNotice && props.attachments.some(({ image }) => image) && <small>{provider.imageNotice}</small>}
        </div>
      )}
      <div className="composer-input">
        <textarea
          value={props.text}
          placeholder={`向 ${provider.name} 描述你的任务`}
          aria-label={`向 ${provider.name} 描述你的任务`}
          onChange={(event) => props.onTextChange(event.target.value)}
          onKeyDown={sendOnEnter}
        />
      </div>
      <div className="composer-toolbar">
        <button {...trigger('add')} className="composer-add" aria-label="添加内容"><Icon name="plus" size={20} /></button>
        {permission && (
          <button {...trigger('permission')} className={classNames('composer-permission', permission.risky && 'risky')}>
            <Icon name={permission.icon} size={17} />{permission.name}<Icon name="chevron-down" size={14} />
          </button>
        )}
        <span className="xm-spacer" />
        <span className="composer-model-bar">
          <button {...trigger('provider')} className="provider" title={`切换 AI，当前：${provider.name}`} aria-label={`切换 AI，当前：${provider.name}`}>
            <ProviderLogo name={provider.logo} /><Icon name="chevron-down" size={14} />
          </button>
          {model && (
            <button {...trigger('model')} className="model">
              <span>{model.name}</span>{props.selection.fast && <Icon name="zap" size={14} className="fast" />}<Icon name="chevron-down" size={14} />
            </button>
          )}
          {efforts.length > 0 && effort && <button {...trigger('effort')}>{effort.name}<Icon name="chevron-down" size={14} /></button>}
          <button {...trigger('context')} className="context">
            <ContextRing usedPercent={props.selection.usedPercent} />
            {model?.contextThousands !== undefined && <span className="xm-number">{formatContextSize(model.contextThousands)}</span>}
          </button>
        </span>
        {voice.status === 'listening'
          ? <Listening elapsedSeconds={voice.elapsedSeconds} onFinish={props.onVoiceFinish} />
          : <IconButton {...trigger('voice')} icon="mic" iconSize={19} label="语音输入" onClick={voice.status === 'ready' ? props.onVoiceStart : trigger('voice').onClick} />}
        <button type="button" className="composer-send" title="开始" aria-label="开始" disabled={!ready} onClick={props.onSend}><Icon name="arrow-up" size={20} /></button>
      </div>
      {menu && (
        <Popover key={menu} compact anchor={anchor} boundary={container} width={menuWidths[menu]} label={menuLabels[menu]} onClose={() => setMenu(null)}>
          <PopoverCard>
            {menu === 'provider' && (
              <ProviderMenu
                providers={props.providers}
                selectedId={provider.id}
                teamwork={{ enabled: props.teamworkEnabled, onChange: props.onTeamworkChange }}
                onSelect={(id) => act(() => props.onProviderChange(id))}
              />
            )}
            {menu === 'model' && <ModelMenu provider={provider} selection={props.selection} onChange={(change) => choose(change, change.fast !== undefined)} />}
            {menu === 'effort' && <EffortMenu provider={provider} selection={props.selection} onChange={(change) => choose(change, true)} />}
            {menu === 'permission' && <PermissionMenu provider={provider} selection={props.selection} onChange={(change) => choose(change)} />}
            {menu === 'context' && <ContextMenu contextThousands={model?.contextThousands} usedPercent={props.selection.usedPercent} onCompact={() => act(props.onCompact)} />}
            {menu === 'add' && (
              <AddMenu
                acceptsImages={model?.acceptsImages ?? false}
                modelName={model?.name ?? provider.name}
                folders={props.folders}
                folderId={props.folderId}
                skills={props.skills}
                chosenSkillIds={props.chosenSkillIds}
                desktopControl={props.desktopControl}
                planMode={provider.planModeLabel === undefined ? undefined : { label: provider.planModeLabel, enabled: Boolean(props.selection.planMode), onChange: (planMode) => props.onSelectionChange({ planMode }) }}
                onUpload={() => act(props.onUpload)}
                onFolderChange={(id) => act(() => props.onFolderChange(id))}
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
