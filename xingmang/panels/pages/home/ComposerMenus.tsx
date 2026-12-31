import { useId, useState, type ReactNode } from 'react'
import type { OpenFeatures } from '../../app/features'
import { classNames } from '../../ui/class-names'
import { Button, MenuRow, Segmented, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ProviderBadge } from '../../ui/ProviderLogo'
import { formatContextSize, resolveComposer } from './composer-state'
import { SkillsMenu, type SkillMenuState } from './SkillsMenu'
import type { ComposerFolder, ComposerProvider, ComposerSelection, ComposerSkill, VoiceInputState } from './types'

interface ChoiceProps {
  selected: boolean
  title: string
  detail?: string
  leading?: ReactNode
  trailing?: ReactNode
  disabled?: boolean
  highlight?: boolean
  onSelect(): void
}

function Choice({ selected, title, detail, leading, trailing, disabled, highlight = true, onSelect }: ChoiceProps) {
  return (
    <button type="button" role="menuitemradio" aria-checked={selected} disabled={disabled} className={classNames('xm-choice', selected && highlight && 'selected')} onClick={onSelect}>
      {leading}
      <span className="xm-spacer"><b>{title}</b>{detail && <small>{detail}</small>}</span>
      {trailing}
      {(highlight || selected) && <span className="xm-choice-check">{selected && <Icon name="check" size={17} />}</span>}
    </button>
  )
}

interface ProviderMenuProps {
  providers: ReadonlyArray<ComposerProvider>
  selectedId: string | undefined
  /** 选的这家当主 AI，能不能把活分给别家。不给就不显示这个开关。 */
  teamwork?: { enabled: boolean; onChange(enabled: boolean): void }
  onSelect(id: string): void
}

export function ProviderMenu({ providers, selectedId, teamwork, onSelect }: ProviderMenuProps) {
  return (
    <>
      {teamwork?.enabled && <div className="composer-menu-heading">主 AI</div>}
      {providers.map((provider) => (
        <Choice
          key={provider.id}
          selected={provider.id === selectedId}
          highlight={false}
          title={provider.name}
          disabled={provider.unavailable && !provider.installable && !provider.modelReadFailure}
          leading={<ProviderBadge name={provider.logo} />}
          trailing={provider.stateLabel && <span className="xm-choice-state">{provider.stateLabel}</span>}
          onSelect={() => onSelect(provider.id)}
        />
      ))}
      {teamwork && (
        <div className="composer-teamwork">
          <span>多 AI 分工</span>
          <Switch label="多 AI 分工" checked={teamwork.enabled} onChange={teamwork.onChange} />
        </div>
      )}
    </>
  )
}

interface SelectionMenuProps {
  provider: ComposerProvider
  selection: ComposerSelection
  onChange(change: Partial<ComposerSelection>): void
}

export function ModelMenu({ provider, selection, onChange }: SelectionMenuProps) {
  const { model: current } = resolveComposer(provider, selection)
  const { fastMode } = provider
  return (
    <>
      {provider.models.map((model) => (
        <Choice
          key={model.id}
          selected={model.id === current?.id}
          title={model.name}
          detail={model.description}
          trailing={model.contextThousands !== undefined && <span className="xm-number faint">{formatContextSize(model.contextThousands)}</span>}
          onSelect={() => onChange({ modelId: model.id })}
        />
      ))}
      {fastMode && (
        <>
          <div className="xm-menu-rule" />
          <div className="composer-menu-option">
            <span>{fastMode.label}</span>
            {fastMode.style === 'segmented'
              ? (
                <Segmented
                  label={fastMode.label}
                  options={[{ value: 'standard', label: '标准' }, { value: 'fast', label: '快速' }]}
                  value={selection.fast ? 'fast' : 'standard'}
                  onChange={(value) => onChange({ fast: value === 'fast' })}
                />
              )
              : <Switch label={fastMode.label} checked={Boolean(selection.fast)} onChange={(fast) => onChange({ fast })} />}
          </div>
        </>
      )}
    </>
  )
}

export function EffortMenu({ provider, selection, onChange }: SelectionMenuProps) {
  const { efforts, effort } = resolveComposer(provider, selection)
  const current = efforts.findIndex(({ id }) => id === effort?.id)
  const step = 100 / Math.max(1, efforts.length)
  return (
    <>
      <div className="composer-effort">
        <div className="composer-effort-title"><b>{effort?.name ?? '未选择'}</b><span>{effort?.description ?? `使用 ${provider.name} 的默认设置`}</span></div>
        <div className="composer-effort-scale" role="group" aria-label="思考强度">
          <i style={{ left: `${step / 2}%`, right: `${step / 2}%` }} />
          <i className="filled" style={{ left: `${step / 2}%`, width: `${step * Math.max(0, current)}%` }} />
          {efforts.map((option, index) => (
            <button
              key={option.id}
              type="button"
              role="menuitemradio"
              aria-checked={index === current}
              className={classNames(index < current && 'passed', index === current && 'current')}
              onClick={() => onChange({ effortId: option.id })}
            >
              <u /><span>{option.name}</span>
            </button>
          ))}
        </div>
      </div>
      {provider.extraEffort && (
        <>
          <div className="xm-menu-rule" />
          <div className="composer-menu-option">
            <b>{provider.extraEffort.label}</b>
            <Switch label={provider.extraEffort.label} checked={Boolean(selection.extraEffort)} onChange={(extraEffort) => onChange({ extraEffort })} />
          </div>
        </>
      )}
    </>
  )
}

// 分工由 decidePermission 统一确认操作，不采用主 AI 在普通对话里的放行规则。
function describeTeamworkPermission(id: string): string {
  if (id === 'ask') return '写入清单外的文件、移动或删除文件、运行命令前都需您确认'
  // Claude Code 的“计划”只切换交互方式，不会改掉原先选择的权限。
  if (id === 'plan') return '沿用已选的文件权限。删除文件和运行命令前仍需您确认'
  return '可自动写入和移动工作文件夹内的普通文件。删除文件和运行命令前仍需您确认'
}

export function PermissionMenu({ provider, selection, onChange, teamworkEnabled = false }: SelectionMenuProps & { teamworkEnabled?: boolean }) {
  const { permission: current } = resolveComposer(provider, selection)
  return (
    <div className="composer-permissions">
      {provider.permissions.map((permission) => (
        <Choice
          key={permission.id}
          selected={permission.id === current?.id}
          title={permission.name}
          detail={teamworkEnabled ? describeTeamworkPermission(permission.id) : permission.description}
          leading={<span className={classNames('xm-choice-icon', permission.risky && 'risky')}><Icon name={permission.icon} size={18} /></span>}
          onSelect={() => onChange({ permissionId: permission.id })}
        />
      ))}
    </div>
  )
}

interface ContextMenuProps {
  contextThousands?: number
  usedPercent: number | null
  /** 工具不支持时不给，就不显示按钮。 */
  onCompact?(): void
}

export function ContextMenu({ contextThousands, usedPercent, onCompact }: ContextMenuProps) {
  if (usedPercent === null || contextThousands === undefined) {
    return (
      <div className="composer-context">
        <b>上下文窗口</b>
        <div className="composer-context-size">{contextThousands === undefined ? '未知' : formatContextSize(contextThousands)}</div>
        <div className="composer-context-note">首次回复后显示用量</div>
      </div>
    )
  }
  return (
    <div className="composer-context">
      <div className="composer-context-title"><b>上下文窗口</b><span className="xm-number">{usedPercent}%</span></div>
      <div className="composer-context-usage">已使用 {Math.round(contextThousands * usedPercent / 100)}K，共 {formatContextSize(contextThousands)}</div>
      <div className="composer-context-track"><i className={classNames(usedPercent >= 80 && 'nearly-full')} style={{ width: `${usedPercent}%` }} /></div>
      {onCompact && <Button className="composer-context-action" onClick={onCompact}><Icon name="fold-vertical" size={16} />压缩上下文</Button>}
    </div>
  )
}

export interface AddMenuActions {
  /** 还不能上传时不给，那一行就不显示。 */
  onUpload?(): void
  /** null 表示使用默认文件夹。文件夹已经定了、换不了时不给。 */
  onFolderChange?(id: string | null): void
  onBrowseFolder(): void
  onSkillToggle(id: string): void
  onDesktopControl(): void
  onInspiration(): void
}

export interface AddMenuOptions {
  folders: ReadonlyArray<ComposerFolder>
  folderId: string | null
  skills: ReadonlyArray<ComposerSkill>
  chosenSkillIds: ReadonlyArray<string>
  /** 技能读到哪了、这个 AI 用不用得了。不给就只列 `skills`。 */
  skillMenu?: SkillMenuState
  /** 没在设置里打开过、已经能用、这次对话正在用。 */
  desktopControl: 'off' | 'ready' | 'on'
}

interface AddMenuProps extends AddMenuActions, AddMenuOptions {
  openFeatures: OpenFeatures
  acceptsImages: boolean
  modelName: string
  planMode?: { label: string; enabled: boolean; onChange(enabled: boolean): void }
}

export const defaultFolderLabel = '默认文件夹'
export const defaultFolderNote = '没选文件夹的对话都放在这里'
const desktopControlHints = { off: '未启用', ready: '', on: '已开启' } as const

export function DefaultFolderOption({ selected, onSelect }: { selected: boolean; onSelect(): void }) {
  const noteId = useId()
  return (
    <button type="button" role="menuitem" className="xm-menu-row composer-default-folder" aria-label={defaultFolderLabel} aria-describedby={noteId} aria-current={selected || undefined} onClick={onSelect}>
      <Icon name="folder" size={18} />
      <span className="xm-spacer">{defaultFolderLabel}<small id={noteId}>{defaultFolderNote}</small></span>
      {selected && <Icon name="check" size={16} className="xm-menu-check" />}
    </button>
  )
}

function SubmenuHeading({ title, onBack }: { title: string; onBack(): void }) {
  return (
    <>
      <button type="button" className="xm-menu-row composer-menu-back" onClick={onBack}><Icon name="chevron-left" size={18} />{title}</button>
      <div className="xm-menu-rule" />
    </>
  )
}

type AddMenuEntries = Pick<AddMenuProps, 'openFeatures' | 'onUpload' | 'onFolderChange'> & { planModeLabel?: string }

/** “+”里面一行都没有时，连“+”也不显示。 */
export function hasAddMenuEntries({ openFeatures, onUpload, onFolderChange, planModeLabel }: AddMenuEntries): boolean {
  return Boolean(onUpload || onFolderChange || planModeLabel !== undefined) || openFeatures.has('skills') || openFeatures.has('desktop-control') || openFeatures.has('inspiration')
}

export function AddMenu(props: AddMenuProps) {
  const { onFolderChange, onUpload, openFeatures } = props
  const [submenu, setSubmenu] = useState<'folder' | 'skills' | null>(null)
  const checked = <Icon name="check" size={16} className="xm-menu-check" />
  if (submenu === 'folder' && onFolderChange) {
    return (
      <>
        <SubmenuHeading title="工作文件夹" onBack={() => setSubmenu(null)} />
        <DefaultFolderOption selected={props.folderId === null} onSelect={() => onFolderChange(null)} />
        {props.folders.map(({ id, name }) => <MenuRow key={id} icon="folder" label={name} trailing={props.folderId === id && checked} onSelect={() => onFolderChange(id)} />)}
        <MenuRow icon="folder-search" label="选择其他文件夹" onSelect={props.onBrowseFolder} />
      </>
    )
  }
  if (submenu === 'skills') {
    return (
      <>
        <SubmenuHeading title="使用技能" onBack={() => setSubmenu(null)} />
        <SkillsMenu skills={props.skills} chosenSkillIds={props.chosenSkillIds} menu={props.skillMenu} onSkillToggle={props.onSkillToggle} />
      </>
    )
  }
  const folder = props.folders.find(({ id }) => id === props.folderId)
  const skillCount = props.chosenSkillIds.length
  return (
    <>
      {onUpload && <MenuRow icon="paperclip" label={props.acceptsImages ? '上传图片和文件' : '上传文件'} onSelect={onUpload} />}
      {onUpload && !props.acceptsImages && <MenuRow icon="image-off" label="图片" hint={`${props.modelName} 不支持图片`} disabled />}
      {onFolderChange && <MenuRow icon="folder" label="工作文件夹" hint={folder?.name ?? defaultFolderLabel} opensMore onSelect={() => setSubmenu('folder')} />}
      {openFeatures.has('skills') && <MenuRow icon="wand-sparkles" label="使用技能" hint={skillCount ? `${skillCount} 个` : ''} opensMore onSelect={() => setSubmenu('skills')} />}
      {openFeatures.has('desktop-control') && <MenuRow icon="mouse-pointer-click" label="电脑操控" hint={desktopControlHints[props.desktopControl]} opensMore={props.desktopControl === 'off'} onSelect={props.onDesktopControl} />}
      {openFeatures.has('inspiration') && <MenuRow icon="lightbulb" label="从灵感开始" opensMore onSelect={props.onInspiration} />}
      {props.planMode && (
        <>
          <div className="xm-menu-rule" />
          <div className="xm-menu-row composer-plan-mode">
            <Icon name="list-checks" size={18} />
            <span className="xm-spacer">{props.planMode.label}</span>
            <Switch label="计划模式" checked={props.planMode.enabled} onChange={props.planMode.onChange} />
          </div>
        </>
      )}
    </>
  )
}

interface VoiceMenuProps {
  voice: VoiceInputState
  onDownload(): void
  onCancelDownload(): void
  onOpenSystemSettings(): void
}

export function VoiceMenu({ voice, onDownload, onCancelDownload, onOpenSystemSettings }: VoiceMenuProps) {
  if (voice.status === 'downloading') {
    return (
      <div className="composer-context">
        <div className="composer-context-title"><b>正在下载语音包</b><span className="xm-number">{voice.percent}%</span></div>
        <div className="composer-context-track"><i style={{ width: `${voice.percent}%` }} /></div>
        <div className="composer-voice-cancel"><Button variant="quiet" small onClick={onCancelDownload}>取消</Button></div>
      </div>
    )
  }
  if (voice.status === 'no-permission') {
    return (
      <div className="composer-context">
        <b>麦克风未授权</b>
        <p>请在系统设置中允许星芒 AI 使用麦克风。</p>
        <Button variant="primary" className="composer-context-action" onClick={onOpenSystemSettings}>打开系统设置</Button>
      </div>
    )
  }
  if (voice.status !== 'needs-download') return null
  return (
    <div className="composer-context">
      <b>语音输入</b>
      <p>首次使用需下载语音包（{voice.sizeLabel}），<br />语音在本机识别，无需联网。</p>
      <Button variant="primary" className="composer-context-action" onClick={onDownload}><Icon name="download" size={16} />下载</Button>
    </div>
  )
}
