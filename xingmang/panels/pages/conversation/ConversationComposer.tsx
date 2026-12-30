import { useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { classNames } from '../../ui/class-names'
import { ContextRing } from '../../ui/ContextRing'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { useFileDrop } from '../../ui/use-file-drop'
import { ComposerNotice, pasteFiles, type ComposerProps } from '../home/Composer'
import { MissingNotice } from '../home/MissingNotice'
import { AddMenu, ContextMenu, EffortMenu, hasAddMenuEntries, ModelMenu, PermissionMenu, VoiceMenu } from '../home/ComposerMenus'
import { buildComposerChips, findSendBlock, formatContextSize, resolveComposer, type ComposerChip } from '../home/composer-state'
import type { ComposerProvider, ComposerSelection } from '../home/types'
import { SendOrStopButton } from './SendOrStopButton'
import '../home/home.css'
import './conversation.css'

type InheritedProps = Omit<ComposerProps, 'containerRef' | 'providers' | 'providerId' | 'onProviderChange' | 'teamworkEnabled' | 'onTeamworkChange'>

export type ConversationComposerMenu = 'add' | 'permission' | 'model' | 'effort' | 'context' | 'voice'

export interface ConversationComposerProps extends InheritedProps {
  /** 一条对话从头到尾是同一家，这里不能换。 */
  provider: ComposerProvider
  /** 正在回答：按钮是“停止”，回车不发送，写的字留着。 */
  running: boolean
  /** 已经点了停止，工具还没停下来。 */
  stopping?: boolean
  onStop(): void
  /** 上下文用量没算子智能体的那部分时要写明。 */
  usageExcludesSubagents?: boolean
  /** 不写就是“向某某发送消息”。 */
  placeholder?: string
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  /** 要从外面打开菜单时才给，例如“更换模型”直接打开模型菜单。 */
  menu?: ConversationComposerMenu | null
  onMenuChange?(menu: ConversationComposerMenu | null): void
}

const menuWidths: Readonly<Record<ConversationComposerMenu, number>> = { add: 288, permission: 396, model: 372, effort: 350, context: 316, voice: 300 }
const menuLabels: Readonly<Record<ConversationComposerMenu, string>> = { add: '添加内容', permission: '权限', model: '模型', effort: '思考强度', context: '上下文窗口', voice: '语音输入' }

interface UsageMenuProps {
  selection: ComposerSelection
  contextThousands?: number
  excludesSubagents: boolean
  onCompact?(): void
}

/** 首页那份菜单没有“不含子智能体”这半句。还没有用量时跟首页一样，直接用它的。 */
function UsageMenu({ selection: { usedPercent }, contextThousands, excludesSubagents, onCompact }: UsageMenuProps) {
  if (usedPercent === null || contextThousands === undefined) return <ContextMenu contextThousands={contextThousands} usedPercent={usedPercent} onCompact={onCompact} />
  return (
    <div className="composer-context conversation-usage">
      <div className="composer-context-title"><b>上下文窗口</b><span className="xm-number">{usedPercent}%</span></div>
      <div className="composer-context-usage">已使用 {Math.round(contextThousands * usedPercent / 100)}K，共 {formatContextSize(contextThousands)}{excludesSubagents && '，不含子智能体'}</div>
      <div className="composer-context-track"><i className={classNames(usedPercent >= 80 && 'nearly-full')} style={{ width: `${usedPercent}%` }} /></div>
      {onCompact && <Button className="composer-context-action" onClick={onCompact}><Icon name="fold-vertical" size={16} />压缩上下文</Button>}
    </div>
  )
}

function Listening({ elapsedSeconds, onFinish }: { elapsedSeconds: number; onFinish(keepText: boolean): void }) {
  return (
    <span className="composer-listening" role="status" aria-label="正在听写">
      <span className="composer-listening-bars"><i /><i /><i /><i /><i /></span>
      <time>{Math.floor(elapsedSeconds / 60)}:{String(elapsedSeconds % 60).padStart(2, '0')}</time>
      <button type="button" title="取消，Esc" aria-label="取消听写" onClick={() => onFinish(false)}><Icon name="x" size={16} /></button>
      <button type="button" className="done" title="完成" aria-label="完成听写" onClick={() => onFinish(true)}><Icon name="check" size={16} /></button>
    </span>
  )
}

export function ConversationComposer(props: ConversationComposerProps) {
  const [ownMenu, setOwnMenu] = useState<ConversationComposerMenu | null>(null)
  const menu = props.menu === undefined ? ownMenu : props.menu
  const setMenu = props.onMenuChange ?? setOwnMenu
  const container = useRef<HTMLDivElement>(null)
  const dropping = useFileDrop(container, props.onDropFiles)
  const anchor = useRef<HTMLButtonElement>(null)
  const { provider, selection, openFeatures, voice, running, stopping, onUpload, onFolderChange, onCompact } = props
  const { model, efforts, effort, permission } = resolveComposer(provider, selection)
  const chips = buildComposerChips({ ...props, planMode: Boolean(selection.planMode) })
  const sendBlock = props.sendBlockedBy ?? (props.sendsWhenReady ? undefined : findSendBlock(provider, selection, props.attachments))
  const ready = !running && props.text.trim().length > 0 && sendBlock === undefined
  const effortNotice = efforts.length > 0 && !effort ? `思考强度未选择，将使用 ${provider.name} 的默认设置` : undefined
  const notice = sendBlock ?? selection.notice ?? effortNotice
  const prompt = props.placeholder ?? `向 ${provider.name} 发送消息`

  function trigger(name: ConversationComposerMenu) {
    return {
      type: 'button' as const,
      title: menuLabels[name],
      'aria-haspopup': 'menu' as const,
      'aria-expanded': menu === name,
      ref: menu === name ? anchor : undefined,
      onClick: () => setMenu(menu === name ? null : name),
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
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (ready) props.onSend()
  }

  return (
    <div className="conversation-composer" ref={container} data-dropping={dropping || undefined}>
      {chips.length > 0 && (
        <div className="composer-attachments">
          {chips.map((chip) => (
            <span key={chip.key}>
              <Icon name={chip.icon} size={15} />
              <span className="xm-nowrap">{chip.label}</span>
              {chip.problem !== undefined && <em>{chip.problem}</em>}
              <button type="button" title="移除" aria-label={`移除 ${chip.label}`} onClick={() => removeChip(chip)}><Icon name="x" size={13} /></button>
            </span>
          ))}
          {provider.imageNotice && !sendBlock && props.attachments.some(({ image }) => image) && <small>{provider.imageNotice}</small>}
        </div>
      )}
      <textarea ref={props.textareaRef} rows={1} value={props.text} placeholder={prompt} aria-label={prompt} onChange={(event) => props.onTextChange(event.target.value)} onKeyDown={sendOnEnter} onPaste={(event) => pasteFiles(event, props.onPasteFiles)} />
      <MissingNotice missing={props.missing} />
      {notice && <ComposerNotice notice={notice} blocked={sendBlock !== undefined} onReloadModels={props.onReloadModels} />}
      <div className="conversation-composer-toolbar">
        {hasAddMenuEntries({ openFeatures, onUpload, onFolderChange, planModeLabel: provider.planModeLabel }) && <button {...trigger('add')} className="composer-add" aria-label="添加内容"><Icon name="plus" size={20} /></button>}
        {provider.permissions.length > 0 && (
          <button {...trigger('permission')} className={classNames('composer-permission', (!permission || permission.risky) && 'risky')}>
            <Icon name={permission?.icon ?? 'hand'} size={17} /><span>{permission?.name ?? '选择权限'}</span><Icon name="chevron-down" size={14} />
          </button>
        )}
        <span className="xm-spacer" />
        <span className="composer-model-bar">
          {provider.models.length > 0 && (
            <button {...trigger('model')} className="model">
              <span>{model?.name ?? '选择模型'}</span>{selection.fast && <Icon name="zap" size={14} className="fast" />}<Icon name="chevron-down" size={14} />
            </button>
          )}
          {efforts.length > 0 && <button {...trigger('effort')}>{effort?.name ?? '思考强度'}<Icon name="chevron-down" size={14} /></button>}
          {model && (
            <button {...trigger('context')} className="context">
              <ContextRing usedPercent={selection.usedPercent} />
              {model.contextThousands !== undefined && <span className="xm-number">{formatContextSize(model.contextThousands)}</span>}
            </button>
          )}
        </span>
        {voice.status === 'listening'
          ? <Listening elapsedSeconds={voice.elapsedSeconds} onFinish={props.onVoiceFinish} />
          : openFeatures.has('voice') && <IconButton {...trigger('voice')} icon="mic" iconSize={18} label="语音输入" onClick={voice.status === 'ready' ? props.onVoiceStart : trigger('voice').onClick} />}
        <SendOrStopButton
          stop={running ? { label: stopping ? '正在停止' : '停止', disabled: stopping, onStop: props.onStop } : undefined}
          send={{ title: sendBlock ?? '发送', disabled: !ready, onSend: props.onSend }}
        />
      </div>
      {menu && (menu !== 'model' || provider.models.length > 0) && (
        <Popover key={menu} compact anchor={anchor} boundary={container} width={menuWidths[menu]} label={menuLabels[menu]} onClose={() => setMenu(null)}>
          <PopoverCard>
            {menu === 'model' && <ModelMenu provider={provider} selection={selection} onChange={(change) => choose(change, change.fast !== undefined)} />}
            {menu === 'effort' && <EffortMenu provider={provider} selection={selection} onChange={(change) => choose(change, true)} />}
            {menu === 'permission' && <PermissionMenu provider={provider} selection={selection} onChange={(change) => choose(change)} />}
            {menu === 'context' && <UsageMenu selection={selection} contextThousands={model?.contextThousands} excludesSubagents={Boolean(props.usageExcludesSubagents)} onCompact={onCompact && (() => act(onCompact))} />}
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
                planMode={provider.planModeLabel === undefined ? undefined : { label: provider.planModeLabel, enabled: Boolean(selection.planMode), onChange: (planMode) => props.onSelectionChange({ planMode }) }}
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
