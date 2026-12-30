import { useContext, useRef, useState, type RefObject } from 'react'
import type { UiSettingsSnapshot } from '../../../core/settings-contract'
import { EffortMenu, ModelMenu, PermissionMenu } from '../home/ComposerMenus'
import { resolveComposer } from '../home/composer-state'
import type { ComposerProvider, ComposerSelection } from '../home/types'
import { classNames } from '../../ui/class-names'
import { Button, Segmented, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { OverlayRootContext, Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { InstructionsDialog } from './InstructionsDialog'
import type { DraftEditor } from '../shared/unsaved-text'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import type { SettingsActionResult } from './use-settings-action'
import '../home/home.css'

export type ConversationStyle = 'chat' | 'terminal'

export interface TeamworkPreferences {
  enabled: boolean
  /** 做完以后由另一个 AI 检查。 */
  crossCheck: boolean
  memberIds: ReadonlyArray<string>
}

export interface WorkPreferences {
  /** 只给客户看的名字，不是拿去用的路径。 */
  folderLabel: string
  instructions: string
  claudeWritesInsideProject: boolean
  claudeWriteBoundary?: UiSettingsSnapshot['claudeWriteBoundary']
  omitAiSignature: boolean
  autoUpdateTools: boolean
}

function describeWriteBoundary(work: WorkPreferences): string {
  switch (work.claudeWriteBoundary) {
    case 'enabled': return work.claudeWritesInsideProject ? '已应用，写入限制已开启。' : '偏好尚未应用，写入限制仍然开启。'
    case 'disabled': return work.claudeWritesInsideProject ? '偏好尚未应用，写入限制仍然关闭。' : '已应用，写入限制已关闭。'
    case 'personal-enabled': return '沿用个人设置，写入限制已开启。星芒不会覆盖你的设置。'
    case 'personal-disabled': return '沿用个人设置，写入限制已关闭。星芒不会覆盖你的设置。'
    case 'later': return '仅保存了偏好，尚未应用。下次用当前账号配置 Claude Code 时再应用。'
    default: return '暂时无法确认写入限制，请检查 Claude Code 的设置。'
  }
}

interface ConversationPageProps {
  /** 没有能选的就不显示“新对话”这一段。 */
  providers: ReadonlyArray<ComposerProvider>
  /** 能当默认的几家，按这个先后显示。 */
  defaultCandidateIds: ReadonlyArray<string>
  defaultProviderId: string
  selections: Readonly<Record<string, ComposerSelection>>
  /** 不给就不显示这一段。 */
  teamwork?: TeamworkPreferences
  /** 不给就不显示这一段。 */
  style?: ConversationStyle
  /** 单独设过的几家。 */
  styleOverrides?: Readonly<Record<string, ConversationStyle>>
  work: WorkPreferences
  /** 这台电脑上改不了的几项，不显示。 */
  unavailable?: ReadonlyArray<string>
  onDefaultProviderChange(id: string): void
  onSelectionChange(providerId: string, change: Partial<ComposerSelection>): void
  onTeamworkChange?(change: Partial<TeamworkPreferences>): void
  onStyleChange?(style: ConversationStyle): void
  onStyleOverride?(providerId: string, style: ConversationStyle): void
  onWorkChange(change: Partial<Pick<WorkPreferences, 'claudeWritesInsideProject' | 'omitAiSignature' | 'autoUpdateTools'>>): void
  onPickFolder(): void
  /** 没存就关掉的自定义指令。放在外面，去看别的页再回来还在。 */
  instructionsDraft?: string
  instructionsRetryText?: string
  instructionsEditor?: DraftEditor | null
  onInstructionsDraftChange(draft: string | undefined): void
  onSaveInstructions(text: string): Promise<SettingsActionResult>
}

type SelectionMenuKind = 'model' | 'effort' | 'permission'

const menuWidths: Readonly<Record<SelectionMenuKind, number>> = { model: 372, effort: 350, permission: 396 }
const menuLabels: Readonly<Record<SelectionMenuKind, string>> = { model: '模型', effort: '思考强度', permission: '权限' }
const styleChoices: ReadonlyArray<{ value: ConversationStyle; label: string; detail: string }> = [
  { value: 'chat', label: '聊天', detail: '图形界面，支持图片' },
  { value: 'terminal', label: '命令行', detail: '各工具原生命令行' },
]

function ProviderName({ provider }: { provider: ComposerProvider }) {
  return <span className="settings-provider"><i><ProviderLogo name={provider.logo} size={18.7} onLight /></i><b>{provider.name}</b></span>
}

interface SelectionButtonProps {
  kind: SelectionMenuKind
  providerName: string
  value: string
  risky?: boolean
  open: boolean
  onOpen(anchor: HTMLButtonElement): void
}

function SelectionButton({ kind, providerName, value, risky, open, onOpen }: SelectionButtonProps) {
  return (
    <button type="button" className={classNames('settings-choice', risky && 'risky')} aria-haspopup="menu" aria-expanded={open} aria-label={`${providerName} 的${menuLabels[kind]}，当前：${value}`} onClick={(event) => onOpen(event.currentTarget)}>
      <span>{value}</span><Icon name="chevron-down" size={15} />
    </button>
  )
}

function StylePicture({ style }: { style: ConversationStyle }) {
  if (style === 'terminal') return <span className="settings-style-picture terminal"><i style={{ width: '40%' }} /><i className="answer" style={{ width: '56%' }} /><i style={{ width: '34%' }} /><i className="cursor" /></span>
  return <span className="settings-style-picture"><i className="question" /><i style={{ width: '62%' }} /><i style={{ width: '44%' }} /><i className="box"><u /></i></span>
}

export function ConversationPage(props: ConversationPageProps) {
  const { providers, teamwork, style, styleOverrides = {}, work, unavailable = [] } = props
  const [menu, setMenu] = useState<{ providerId: string; kind: SelectionMenuKind } | null>(null)
  const [stylesOpen, setStylesOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const root = useContext(OverlayRootContext)
  const anchor = useRef<HTMLButtonElement | null>(null)
  const openProvider = providers.find(({ id }) => id === menu?.providerId)
  const separate = providers.filter(({ id }) => styleOverrides[id] !== undefined && styleOverrides[id] !== style)

  function openMenu(providerId: string, kind: SelectionMenuKind) {
    return (button: HTMLButtonElement) => {
      anchor.current = button
      setMenu({ providerId, kind })
    }
  }

  function changeSelection(change: Partial<ComposerSelection>) {
    if (!menu) return
    props.onSelectionChange(menu.providerId, change)
    if (change.modelId !== undefined || change.permissionId !== undefined) setMenu(null)
  }

  return (
    <SettingsPage section="conversation">
      {providers.length > 0 && (
        <>
          <SettingsHeading>新对话</SettingsHeading>
          <SettingsCard>
            <SettingsRow title="默认 AI" className="wraps">
              <span className="xm-segmented" role="radiogroup" aria-label="默认 AI">
                {props.defaultCandidateIds.flatMap((id) => providers.filter((provider) => provider.id === id)).map((provider) => (
                  <button key={provider.id} type="button" role="radio" aria-checked={provider.id === props.defaultProviderId} onClick={() => props.onDefaultProviderChange(provider.id)}>
                    <ProviderLogo name={provider.logo} size={16} />{provider.name}
                  </button>
                ))}
              </span>
            </SettingsRow>
            <div className="settings-row settings-defaults heading" aria-hidden="true"><span>默认配置</span><span>模型</span><span>思考强度</span><span>权限</span></div>
            {providers.map((provider) => {
              const { model, effort, efforts, permission } = resolveComposer(provider, props.selections[provider.id] ?? { usedPercent: null })
              const isOpen = (kind: SelectionMenuKind) => menu?.providerId === provider.id && menu.kind === kind
              return (
                <div key={provider.id} className="settings-row settings-defaults" role="group" aria-label={provider.name}>
                  <ProviderName provider={provider} />
                  <SelectionButton kind="model" providerName={provider.name} value={model?.name ?? '未选择'} open={isOpen('model')} onOpen={openMenu(provider.id, 'model')} />
                  {efforts.length > 0
                    ? <SelectionButton kind="effort" providerName={provider.name} value={effort?.name ?? '默认'} open={isOpen('effort')} onOpen={openMenu(provider.id, 'effort')} />
                    : <span />}
                  <SelectionButton kind="permission" providerName={provider.name} value={permission?.name ?? '未选择'} risky={permission?.risky} open={isOpen('permission')} onOpen={openMenu(provider.id, 'permission')} />
                </div>
              )
            })}
          </SettingsCard>
        </>
      )}
      {teamwork && (
        <>
          <SettingsHeading>多 AI 分工</SettingsHeading>
          <SettingsCard>
            <SettingsRow title="自动分工" description="任务较复杂时，由主 AI 分配给其他 AI"><Switch label="自动分工" checked={teamwork.enabled} onChange={(enabled) => props.onTeamworkChange?.({ enabled })} /></SettingsRow>
            <SettingsRow title="由另一个 AI 检查"><Switch label="由另一个 AI 检查" checked={teamwork.crossCheck} onChange={(crossCheck) => props.onTeamworkChange?.({ crossCheck })} /></SettingsRow>
            <SettingsRow title="参与分工的 AI">
              <span className="settings-members">
                {providers.map((provider) => {
                  const missing = provider.stateLabel !== undefined
                  const joined = !missing && teamwork.memberIds.includes(provider.id)
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      title={missing ? `${provider.name}，${provider.stateLabel}` : provider.name}
                      aria-label={missing ? `${provider.name}，${provider.stateLabel}` : provider.name}
                      aria-pressed={joined}
                      disabled={missing}
                      onClick={() => props.onTeamworkChange?.({ memberIds: joined ? teamwork.memberIds.filter((id) => id !== provider.id) : [...teamwork.memberIds, provider.id] })}
                    >
                      <ProviderLogo name={provider.logo} size={20} />
                    </button>
                  )
                })}
              </span>
            </SettingsRow>
          </SettingsCard>
        </>
      )}
      {style && (
        <>
          <SettingsHeading>AI 对话方式</SettingsHeading>
          <div className="settings-styles" role="radiogroup" aria-label="AI 对话方式">
            {styleChoices.map(({ value, label, detail }) => (
              <button key={value} type="button" role="radio" aria-checked={value === style} aria-label={`${label}，${detail}`} className="settings-card settings-style" onClick={() => props.onStyleChange?.(value)}>
                <StylePicture style={value} />
                <span className="settings-style-name"><i className="settings-radio" /><span><b>{label}</b><small>{detail}</small></span></span>
              </button>
            ))}
          </div>
          <SettingsCard className="settings-separate-styles">
            <button type="button" className="settings-row settings-disclosure" aria-expanded={stylesOpen} onClick={() => setStylesOpen(!stylesOpen)}>
              <span>单独设置</span>
              {separate.length > 0 && <small>{separate.map(({ name }) => name).join('、')} 已单独设置</small>}
              <Icon name="chevron-down" size={17} />
            </button>
            {stylesOpen && providers.map((provider) => (
              <div key={provider.id} className="settings-row">
                <ProviderName provider={provider} />
                <Segmented<ConversationStyle> label={`${provider.name} 的对话方式`} options={styleChoices.map(({ value, label }) => ({ value, label }))} value={styleOverrides[provider.id] ?? style} onChange={(value) => props.onStyleOverride?.(provider.id, value)} />
              </div>
            ))}
          </SettingsCard>
        </>
      )}
      <SettingsHeading>工作设置</SettingsHeading>
      <SettingsCard>
        <SettingsRow title="工作文件夹" description={<><span>{work.folderLabel}</span><br />用于命令行工具和插件，首页对话和智能编程需单独选择。</>}><Button onClick={props.onPickFolder}><Icon name="folder-open" size={16} />更改</Button></SettingsRow>
        <SettingsRow title="自定义指令" description={props.instructionsDraft !== undefined && props.instructionsDraft.trim() !== work.instructions.trim() ? '有未保存的修改' : work.instructions || '未设置'} className="settings-one-line"><Button onClick={() => setEditing(true)}>编辑</Button></SettingsRow>
        {!unavailable.includes('claudeWritesInsideProject') && (
          <SettingsRow title="只在项目文件夹内写入" description={<>
            <strong role="status">{describeWriteBoundary(work)}</strong><br />
            开关表示你的偏好。仅对星芒配置的 Claude Code 生效，修改后需重新打开。只限制新建和修改文件，读取文件和终端命令不受此限制。
          </>}>
            <Switch label="只在项目文件夹内写入" checked={work.claudeWritesInsideProject} onChange={(claudeWritesInsideProject) => props.onWorkChange({ claudeWritesInsideProject })} />
          </SettingsRow>
        )}
        {!unavailable.includes('omitAiSignature') && <SettingsRow title="提交代码时不添加 AI 署名" description="仅对星芒配置的 Claude Code 和星芒内的 Claude Code 对话生效"><Switch label="提交代码时不添加 AI 署名" checked={work.omitAiSignature} onChange={(omitAiSignature) => props.onWorkChange({ omitAiSignature })} /></SettingsRow>}
        <SettingsRow title="命令行工具始终安装最新版本"><Switch label="命令行工具始终安装最新版本" checked={work.autoUpdateTools} onChange={(autoUpdateTools) => props.onWorkChange({ autoUpdateTools })} /></SettingsRow>
      </SettingsCard>
      {menu && openProvider && (
        <Popover anchor={anchor as RefObject<HTMLElement | null>} width={menuWidths[menu.kind]} label={`${openProvider.name} 的${menuLabels[menu.kind]}`} compact onClose={() => setMenu(null)}>
          <PopoverCard>
            {menu.kind === 'model' && <ModelMenu provider={openProvider} selection={props.selections[openProvider.id] ?? { usedPercent: null }} onChange={changeSelection} />}
            {menu.kind === 'effort' && <EffortMenu provider={openProvider} selection={props.selections[openProvider.id] ?? { usedPercent: null }} onChange={changeSelection} />}
            {menu.kind === 'permission' && <PermissionMenu provider={openProvider} selection={props.selections[openProvider.id] ?? { usedPercent: null }} onChange={changeSelection} />}
          </PopoverCard>
        </Popover>
      )}
      {(editing || props.instructionsEditor) && (
        <OverlayRootContext value={props.instructionsEditor?.root ?? root}>
          <InstructionsDialog value={work.instructions} draft={props.instructionsDraft} retryText={props.instructionsRetryText} onDraftChange={props.onInstructionsDraftChange} onSave={props.onSaveInstructions} onClose={() => {
            setEditing(false)
            props.instructionsEditor?.close()
          }} />
        </OverlayRootContext>
      )}
    </SettingsPage>
  )
}
