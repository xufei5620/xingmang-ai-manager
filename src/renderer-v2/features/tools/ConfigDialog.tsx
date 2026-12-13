import { useEffect, useRef, useState } from 'react'
import { Archive, Check, ChevronRight, Copy, Eye, FolderOpen, KeyRound, RefreshCw, Save, ShieldCheck } from 'lucide-react'
import type { AccountKey, AccountSourceSwitchResult, AppConfigSummary, CliModelHints, CodexDesktopLocaleStatus, CodexWorkspacePermissionStatus } from '../../../../electron/ipc-contract'
import { resolveCliModelDefault, resolveDefaultCliModel } from '../../../../electron/cli-model-defaults'
import { defaultDeepSeekCodexModel, deepSeekKeyIssue, deepSeekKeyMessages, isDeepSeekCodexModel, type DeepSeekCodexModel } from '../../../../electron/deepseek-platform'
import { BrandIcon, Button, Dialog, Input, Pill, Segment, Select, useToast } from '../../ui'
import { officialAccountNames, officialAccountNotes, tools } from '../../registry/tools'
import { brokenConfigDetails, brokenConfigOf, brokenConfigRepairTarget, codexNeedsRepair, foreignKeyKind, isToolId, providerFor, sourceFor, switchAccountLabel, type ToolId } from './model'
import { applyManualSourceMarker, getSourceMarkerStorage } from './source-marker'
import type { ToolsApi } from './api'
import { accountKeyDescription, AUTOMATIC_KEY, CURRENT_KEY, currentKeyLabel, initialKeyChoice, listedAccountKeys, manualKeyIssue, manualKeyPreview, type ConfigKeyMetadata } from './key-selection'
import { describeChineseLocale, describeChineseLocaleResult, describeWorkspaceTrustResult, macLocaleNote } from './locale-status'
import { codexModelChoices, isHiddenCodexModel, type CodexModelFilter } from './model-filter'
import { DialogExitButton, DialogExitLink, RadioCards, type RadioCardOption } from './dialog-parts'
import { isKeyGroupRejection, KeyGroupRejectedNotice, modelCheckFailure, type KeyGroupRejection } from './key-group-rejection'
import { OptionPicker, type PickerOption } from './OptionPicker'
import { OtherModelsDialog } from './OtherModelsDialog'
import { errorMessage, FailureReason, failureWithDetail } from '../../business-common'
import { useLatestRequest } from '../../latest-request'
import { currentWindowOs } from '../app/window-os'
import './tools.css'

type SourceChoice = 'account' | 'official' | 'manual' | 'deepseek' | 'unknown'
// 保存这类操作失败时连原话一起留着，红字和页顶红条一个认法（FailureReason）：认得出是「工具正在
// 运行」这类原因就先说原因，原来那句跟在后面。没过前置检查的提示还是一句话。
type DialogError = string | ReturnType<typeof failureWithDetail> | KeyGroupRejection
interface ConfigDraft { source: SourceChoice; keyId: string; secret: string; model: string; validatedSecret: string; dirty: boolean }
/** 保存成功后页顶那句按哪种说：重置、换成官方账号，还是一般的保存。 */
export type ConfigSaveOutcome = 'saved' | 'reset' | 'official'
/** DeepSeek 开放平台的两个型号在界面上的写法（DeepSeek 官方的写法，跟 Codex 里显示的一样）。 */
const deepSeekModelNames: Record<DeepSeekCodexModel, string> = { 'deepseek-flash': 'DeepSeek-Flash', 'deepseek-v4-pro': 'DeepSeek-V4-Pro' }
const deepSeekModelOptions = [
  { value: 'deepseek-flash', label: 'DeepSeek-Flash（推荐，支持图片识别）' },
  { value: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro' },
]
export interface ConfigDialogProps {
  api: ToolsApi
  tool: ToolId
  config: AppConfigSummary
  signedIn: boolean
  /** 'non-gpt' = Codex 首页「换用别家模型」进来的，开的是那个小弹窗，不是整份配置。 */
  initialModelFilter?: CodexModelFilter
  /** 'deepseek' = 首页来源菜单点「DeepSeek 开放平台」进来的，先选好那张卡（只认 Codex）。缺省 = 按工具现在的来源。 */
  initialSource?: 'deepseek'
  /** 只有星芒的密钥确定是 sk- 开头，填密钥时才按这个格式拦；缺省 = 只拦空的（旧行为）。 */
  strictKeyFormat?: boolean
  /**
   * 「查看 ChatGPT 账号额度」：先关掉配置（有没保存的修改照旧先问），再打开额度弹窗——同一时间只开一个弹窗。
   * 缺省 = 不给这个链接。
   */
  onOfficialQuota?(): void
  onClose(): void
  /**
   * 工具自己都读不了这份配置时（brokenConfigOf），顶上那行说明旁边的「立即修复」：先关掉配置（有没保存的修改照旧先问），
   * 再走首页同一颗按钮。缺省 = 不给这颗按钮（旧行为，只能展开「高级」点重置）。
   */
  onRepair?(tool: ToolId): void
  onRefresh(): Promise<void>
  /** askCommandConfirmation：切回官方以后主进程说要问一句「要不要让官方 Claude Code 先问再执行？」（CommandConfirmationDialog）。 */
  onSaved(warning?: string, outcome?: ConfigSaveOutcome, askCommandConfirmation?: boolean): void
  /**
   * 主进程已经把一把新的 Key（或官方登录）写进这个工具；原样沿用现有 Key 的保存不算。
   * 密钥页靠它收起「还在用刚撤销的密钥」（#546）。缺省 = 不通知（旧行为）。
   */
  onKeyWritten?(tool: ToolId): void
  onLogin(): void
  onKeys(): void
  /** 「高级」里的「查看配置备份」；缺省 = 不给这颗按钮。 */
  onBackups?(): void
  onHelp(): void
  /** 按钮上写的账号名（「改用 <名>」）；没登录为 null。 */
  accountName?: string | null
  /**
   * 来源没确认时的一键「改用当前账号」：备份、写入、自检、失败恢复都在主进程做完，
   * 失败由调用方弹统一的错误框；返回 null = 没切成（没登录时先去登录，或失败了）。
   * 缺省 = 旧行为，只能自己选来源再保存。
   */
  onSwitchAccount?(tool: ToolId): Promise<AccountSourceSwitchResult | null>
}

/**
 * 只给注册表里的工具开配置框。已下线的工具（Gemini）不在注册表里，就算有地方点名它也不开：
 * 星芒不再替它改配置，下面也找不到它的定义。
 */
export function ConfigDialog(props: ConfigDialogProps) {
  if (!isToolId(props.tool)) return null
  const conflict = props.config.providers[providerFor(props.tool)].configurationConflict
  if (conflict) return <ConfigConflictDialog {...props} conflict={conflict} />
  if (props.initialModelFilter === 'non-gpt' && providerFor(props.tool) === 'codex') return <OtherModelsDialog {...props} />
  return <RegisteredToolConfigDialog {...props} />
}

// 先处理原生策略冲突。此时不取账号密钥、检测默认模型或挂载重置入口。
function ConfigConflictDialog({ tool, api, conflict, onBackups, onClose, onRefresh }: ConfigDialogProps & { conflict: string }) {
  const [busy, setBusy] = useState<'open' | 'refresh' | null>(null)
  const [error, setError] = useState('')
  const request = useLatestRequest()
  const name = tools.find((item) => item.id === tool)!.name
  async function run(action: 'open' | 'refresh') {
    if (busy) return
    const current = request.begin()
    setBusy(action)
    setError('')
    try {
      if (action === 'open') await api.openConfigDirectory(tool)
      else await onRefresh()
    } catch (cause) {
      if (current()) setError(errorMessage(cause))
    } finally {
      if (current()) setBusy(null)
    }
  }
  return <Dialog open title={name + ' 设置冲突'} width={480} onClose={onClose} busy={Boolean(busy)} testId="config-dialog"
    footer={<><DialogExitButton disabled={Boolean(busy)}>关闭</DialogExitButton>
      <Button variant="primary" icon={RefreshCw} loading={busy === 'refresh'} disabled={Boolean(busy)} onClick={() => void run('refresh')} testId="tool-conflict-refresh">重新检测</Button></>}>
    <p className="v2-callout is-warn" data-testid="tool-config-conflict">{conflict}</p>
    <p>已保留原有设置。{providerFor(tool) === 'codex' ? 'Codex CLI 和桌面端共用这份配置。' : ''}处理后请重新检测。</p>
    <div className="v2-inline-actions"><Button icon={FolderOpen} disabled={Boolean(busy)} loading={busy === 'open'} onClick={() => void run('open')}>打开配置文件夹</Button>
      {onBackups && <DialogExitButton icon={Archive} disabled={Boolean(busy)} after={onBackups}>查看配置备份</DialogExitButton>}</div>
    {error && <p className="v2-callout is-bad" role="alert">{error}</p>}
  </Dialog>
}

const missingAccountKeyInfo = '尚未获取当前账号的密钥信息，请稍候或点击「刷新密钥」。'

function RegisteredToolConfigDialog({ api, tool, config, signedIn, initialSource: requestedSource, strictKeyFormat = false, onOfficialQuota, onClose, onRepair, onRefresh, onSaved, onKeyWritten, onLogin, onKeys, onBackups, accountName = null, onSwitchAccount }: ConfigDialogProps) {
  const [edited, setEdited] = useState<ConfigDraft | null>(null)
  const [keys, setKeys] = useState<AccountKey[]>([])
  // 账号现在能用的分组：分组用不了的密钥不列。null = 没读到，照旧全列。
  const [usableGroups, setUsableGroups] = useState<string[] | null>(null)
  const [models, setModels] = useState<string[]>([])
  const [modelsDetected, setModelsDetected] = useState(false)
  // 服务状态文件里的型号表：没设型号的工具预选哪个、检测完替他挑哪个，跟登录自动配置一个口径（#1154 附录）。
  // 读到之前（和读不到）按程序自带的那份。
  const [modelHints, setModelHints] = useState<CliModelHints | null>(null)
  // 「检测并保存」的检测这一步没读成：已有密钥的照旧能直接保存，按钮换回「保存配置」。
  const [detectTried, setDetectTried] = useState(false)
  // 打开时自动读的那一次，null = 没在读。只清自己那次：先发的那次晚到时，关不掉后发那次的转圈。
  const [autoDetect, setAutoDetect] = useState<object | null>(null)
  const [keyError, setKeyError] = useState('')
  const [keyRevision, setKeyRevision] = useState(0)
  const [keysLoading, setKeysLoading] = useState(false)
  const [metadata, setMetadata] = useState<ConfigKeyMetadata | null>(null)
  const [metadataError, setMetadataError] = useState('')
  const [metadataLoading, setMetadataLoading] = useState(false)
  const [error, setError] = useState<DialogError>('')
  const [secretError, setSecretError] = useState('')
  // DeepSeek 开放平台「验证密钥」通过的是哪一串（空串 = Codex 里现在那把）；改了密钥就不算。
  const [deepSeekChecked, setDeepSeekChecked] = useState<string | null>(null)
  const [warning, setWarning] = useState('')
  const [busy, setBusy] = useState('')
  const [resetAsk, setResetAsk] = useState(false)
  const [notice, setNotice] = useState('')
  const [locale, setLocale] = useState<CodexDesktopLocaleStatus | null>(null)
  const [permission, setPermission] = useState<CodexWorkspacePermissionStatus | null>(null)
  const [localeText, setLocaleText] = useState('')
  const request = useLatestRequest()
  const active = useRef(true)
  const locked = useRef(false)
  const metadataRequest = useLatestRequest()
  const lastKeyRefresh = useRef(0)
  const desktopLoaded = useRef(false)
  const toast = useToast()
  // 只用来分 Mac 的说法：Mac 上星芒不会替人重开 Codex，也不开那条本机通道。
  const os = currentWindowOs()
  const provider = providerFor(tool)
  const native = config.providers[provider]
  const definition = tools.find((item) => item.id === tool)!
  const sourceStorage = getSourceMarkerStorage()
  const switchLabel = switchAccountLabel(accountName)
  const currentSource = sourceFor(native, provider, sourceStorage)
  // 工具自己读不了的文件，星芒读不出 Key 时会认成官方账号（已知44）。这时先选上首页「立即修复」
  // 会用的那边，展开「高级」点重置就和点「立即修复」一样；读得出官方登录的照旧是官方账号。
  const broken = brokenConfigOf(native, provider)
  const initialSource = currentSource === 'official' && broken && brokenConfigRepairTarget(broken, native) === 'account' ? 'account' : currentSource
  // DeepSeek 开放平台只有 Codex 有。它的型号和另外几种来源不通用：进这张卡用 Codex 里现在的 DeepSeek 型号或默认的，
  // 离开这张卡回到当前账号那边的型号。
  const offersDeepSeek = provider === 'codex'
  const startSource: SourceChoice = requestedSource === 'deepseek' && offersDeepSeek ? 'deepseek'
    // 「被改过」在这个对话框里和「来源未确认」走同一条路：都要先让用户挑一个来源，
    // 挑完保存就把所有权重新写清楚。
    : initialSource === 'missing' ? 'account' : initialSource === 'changed' ? 'unknown' : initialSource
  const deepSeekStartModel = currentSource === 'deepseek' && isDeepSeekCodexModel(native.model) ? native.model : defaultDeepSeekCodexModel
  const relayStartModel = (currentSource !== 'deepseek' && native.model) || resolveCliModelDefault(provider, modelHints)
  // 已经在用 DeepSeek 开放平台时密钥那一格可以空着，沿用 Codex 里现在那把。
  const reusableDeepSeekKey = currentSource === 'deepseek' && native.hasApiKey
  const draft: ConfigDraft = edited ?? {
    source: startSource,
    keyId: initialKeyChoice(native), secret: '', model: startSource === 'deepseek' ? deepSeekStartModel : relayStartModel, validatedSecret: '', dirty: false,
  }
  const deepSeekVerified = draft.source === 'deepseek' && deepSeekChecked === draft.secret
  const selectedKey = keys.find((key) => String(key.id) === draft.keyId && key.status === 1)
  const usingCurrentKey = draft.keyId === CURRENT_KEY
  const usingAutomaticKey = draft.keyId === AUTOMATIC_KEY
  const modelChoices = codexModelChoices(models, 'all', draft.model)
  function refreshKeyOptions(force = false) {
    if (!signedIn || locked.current || keysLoading) return
    if (!force && Date.now() - lastKeyRefresh.current < 500) return
    lastKeyRefresh.current = Date.now()
    setKeyRevision((value) => value + 1)
  }
  function change(patch: Partial<ConfigDraft>) {
    setEdited({ ...draft, ...patch, dirty: true })
    setError('')
    setSecretError('')
    setWarning('')
    setNotice('')
    setResetAsk(false)
  }
  /** 换来源卡。DeepSeek 开放平台的密钥、型号跟另外几种不通用：进出这一张时密钥清空，型号换成那一边的。 */
  function changeSource(source: Exclude<SourceChoice, 'unknown'>) {
    if (source === draft.source) return
    if (source === 'deepseek') change({ source, secret: '', validatedSecret: '', model: deepSeekStartModel })
    else if (draft.source === 'deepseek') change({ source, secret: '', validatedSecret: '', model: relayStartModel })
    else change({ source })
  }
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => {
    let current = true
    void api.cliModelHints().then((value) => { if (current) setModelHints(value) })
    return () => { current = false }
  }, [api])
  useEffect(() => {
    if (!signedIn) return
    let current = true
    lastKeyRefresh.current = Date.now()
    setKeysLoading(true); setKeyError('')
    void api.readUsableGroups().then((groups) => { if (current) setUsableGroups(groups.map((group) => group.name)) }, () => { if (current) setUsableGroups(null) })
    void api.readKeys().then((page) => { if (current) setKeys(page.keys) }).catch((cause) => {
      if (current) setKeyError(errorMessage(cause, '密钥列表暂时无法获取'))
    }).finally(() => { if (current) setKeysLoading(false) })
    return () => { current = false }
  }, [api, signedIn, keyRevision])
  useEffect(() => {
    const owner = metadataRequest.begin()
    if (!signedIn) return
    setMetadataLoading(true)
    setMetadataError('')
    void api.readKeyOptions(tool).then((value) => {
      if (active.current && owner()) {
        setMetadata(value)
        setError(current => current === missingAccountKeyInfo ? '' : current)
      }
    }).catch((cause) => {
      if (active.current && owner()) setMetadataError(errorMessage(cause, '当前密钥信息暂时无法获取'))
    }).finally(() => {
      if (active.current && owner()) setMetadataLoading(false)
    })
    return metadataRequest.invalidate
  }, [api, signedIn, tool, keyRevision])
  useEffect(() => {
    request.invalidate()
    setModels([])
    setModelsDetected(false)
    setDetectTried(false)
    setAutoDetect(null)
    setDeepSeekChecked(null)
    setError('')
  }, [draft.source, draft.keyId, draft.secret])
  // 下拉框里只有已选的那一个型号时，客户会以为只能用它（「为什么没有 6.1 Sol」）。
  // 工具里已经是当前账号的 Key，就在打开窗口时替他读一次：只把读到的放进下拉框，选中的
  // 型号不动、也不算改动（关窗口不会问要不要放弃）；不锁窗口；读不到不出红字，「检测模型」
  // 还在，点了照旧说清原因。没登录不读（这时账号相关的选项都是灰的），也免得没登录跑的
  // Mac 界面检查拿占位 Key 去请求正式服务。
  useEffect(() => {
    if (!signedIn || draft.source !== 'account' || !usingCurrentKey || !native.hasApiKey || !native.matchesRelay) return
    const id = request.begin()
    const flight = {}
    setAutoDetect(flight)
    void api.configuredModels(tool).then(offeredModels).then((result) => {
      if (!active.current || !id()) return
      setModels(result)
      setModelsDetected(true)
    }).catch(() => undefined).finally(() => {
      if (active.current) setAutoDetect((current) => current === flight ? null : current)
    })
  }, [])
  /** 读到的型号先过一遍：Codex 不列 grok-4.6（isHiddenCodexModel），别的工具照原样。 */
  function offeredModels(result: string[]) {
    return provider === 'codex' ? result.filter((model) => !isHiddenCodexModel(model)) : result
  }
  function listModels(target: ConfigDraft) {
    const chosen = keys.find((key) => String(key.id) === target.keyId && key.status === 1)
    return (target.source === 'manual' ? api.manualModels(target.secret)
      : target.keyId === CURRENT_KEY || !chosen ? api.configuredModels(tool) : api.keyModels(chosen.id)).then(offeredModels)
  }
  /** 检测完替用户选好型号：自己填的密钥按读到的挑；已经选了的、工具里本来就配着的不动。 */
  function detectedDraft(target: ConfigDraft, result: string[]): ConfigDraft {
    const suggested = resolveDefaultCliModel(provider, result, target.model, modelHints) ?? ''
    if (target.source === 'manual') return { ...target, validatedSecret: target.secret, model: suggested }
    if (!target.model || (!native.model && !result.includes(target.model))) return { ...target, model: suggested }
    return target
  }
  /** 检测前的检查，过了返回 true；没过的已经写进了提示（没登录的直接去登录）。 */
  function readyToDetect(target: ConfigDraft): boolean {
    if (target.source === 'manual') {
      const issue = manualKeyIssue(target.secret, strictKeyFormat)
      if (issue) { setSecretError(issue); return false }
    }
    if (target.source === 'account' && !signedIn && target.keyId !== CURRENT_KEY) { onLogin(); return false }
    if (target.source === 'account' && target.keyId !== CURRENT_KEY && !keys.some((key) => String(key.id) === target.keyId && key.status === 1)) {
      setError('所选密钥已不可用，请重新选择。'); return false
    }
    return true
  }
  async function detectModels() {
    if (locked.current || !readyToDetect(draft)) return
    const target = draft
    locked.current = true
    const id = request.begin()
    setModelsDetected(false)
    setBusy('检测模型'); setError('')
    try {
      const result = await listModels(target)
      if (!active.current || !id()) return
      setModels(result)
      setModelsDetected(true)
      const next = detectedDraft(target, result)
      if (next !== target) change(next)
      if (!result.length) setError('该密钥无可用模型，请更换密钥后重新检测。')
    } catch (cause) {
      if (active.current && id()) { setError(modelCheckFailure(cause, '模型检测未完成')); setDetectTried(true) }
    }
    finally { locked.current = false; if (active.current) setBusy('') }
  }
  // 底栏「检测并保存」：先列出这把密钥能用的模型，选中的型号能用就接着保存；不能用就停在
  // 这里让用户自己挑，按钮跟着变回「保存配置」。
  async function detectThenSave() {
    if (locked.current || !readyToDetect(draft)) return
    const target = draft
    locked.current = true
    const id = request.begin()
    setModelsDetected(false)
    setBusy('检测并保存'); setError(''); setWarning(''); setNotice('')
    let result: string[] | null = null
    try { result = await listModels(target) }
    catch (cause) { if (active.current && id()) { setError(modelCheckFailure(cause, '模型检测未完成')); setDetectTried(true) } }
    finally { locked.current = false; if (active.current) setBusy('') }
    if (!result || !active.current || !id()) return
    setModels(result)
    setModelsDetected(true)
    const next = detectedDraft(target, result)
    if (next !== target) change(next)
    if (!result.length) { setError('该密钥无可用模型，请更换密钥后重新检测。'); return }
    if (!result.includes(next.model)) { setError('请选择默认模型。'); return }
    if (readyToSave(next, result)) commit('merge', next)
  }
  async function run(label: string, operation: () => Promise<void>) {
    if (locked.current) return
    locked.current = true; setBusy(label); setError(''); setWarning('')
    try { await operation() }
    catch (cause) { if (active.current) setError(failureWithDetail(cause, `${label}失败`)) }
    finally { locked.current = false; if (active.current) setBusy('') }
  }
  /** DeepSeek 开放平台那一格的前置检查：空着时只有 Codex 里本来就有一把 DeepSeek 密钥才放过。 */
  function deepSeekSecretIssue(secret: string): string | null {
    return !secret.trim() && reusableDeepSeekKey ? null : deepSeekKeyIssue(secret)
  }
  /**
   * 主进程报回来的是那五句里的哪一句：密钥本身的问题标在输入框下面，余额、连不上放在底下的红框里。
   * 认得出返回 true；认不出的交给调用方按一般失败说。
   */
  function showDeepSeekFailure(cause: unknown): boolean {
    const message = errorMessage(cause, '')
    const known = Object.values(deepSeekKeyMessages).find((text) => message.includes(text))
    if (!known) return false
    if (known === deepSeekKeyMessages.balance || known === deepSeekKeyMessages.unreachable) setError(known)
    else setSecretError(known)
    return true
  }
  // 「验证密钥」：主进程替客户问 DeepSeek 一次这把密钥能不能用（列型号，不扣钱），密钥明文不回渲染层。
  async function verifyDeepSeek() {
    if (locked.current) return
    const secret = draft.secret
    const issue = deepSeekSecretIssue(secret)
    if (issue) { setSecretError(issue); return }
    locked.current = true
    const id = request.begin()
    setBusy('验证密钥'); setError(''); setSecretError(''); setWarning(''); setNotice('')
    try {
      await api.checkDeepSeekKey(secret)
      if (active.current && id()) setDeepSeekChecked(secret)
    } catch (cause) {
      if (active.current && id() && !showDeepSeekFailure(cause)) setError(deepSeekKeyMessages.unreachable)
    } finally { locked.current = false; if (active.current) setBusy('') }
  }
  // 一键改用当前账号：成功后留在对话框里说一句结果（一闪而过的提示容易看漏），
  // 草稿跟着新配置重来；失败由调用方弹统一的错误框。
  async function switchAccount() {
    if (!onSwitchAccount || locked.current) return
    if (!signedIn) { onLogin(); return }
    locked.current = true; setBusy('改用当前账号'); setError(''); setWarning(''); setNotice('')
    try {
      const result = await onSwitchAccount(tool)
      if (result) onKeyWritten?.(tool)
      if (!active.current || !result) return
      setEdited(null)
      setNotice(result.verified ? `已${switchLabel}，现在可以开始使用。` : `已${switchLabel}。${result.message.replace(/^已改用当前账号[，。]?/, '')}`)
    } finally { locked.current = false; if (active.current) setBusy('') }
  }
  /** 保存与重置共用同一套前置检查；返回 false 表示已经把原因写进了提示。 */
  function readyToSave(target: ConfigDraft, detected: readonly string[]): boolean {
    const current = target.keyId === CURRENT_KEY
    const automatic = target.keyId === AUTOMATIC_KEY
    const chosen = keys.find((key) => String(key.id) === target.keyId && key.status === 1)
    if (target.source === 'unknown') return false
    if (target.source === 'account' && !signedIn && !current) { onLogin(); return false }
    if (target.source === 'account') {
      if (current && !native.hasApiKey) { setError('当前工具没有可保留的密钥，请重新选择。'); return false }
      if (automatic && (!metadata || metadataLoading || metadataError)) { setError(missingAccountKeyInfo); return false }
      if (!current && !automatic && !chosen) { setError('所选密钥已不可用，请重新选择。'); return false }
      if (!current && !automatic && (keysLoading || keyError)) { setError('请先获取最新的账号密钥列表。'); return false }
      if (!automatic && !target.model) { setError('请选择默认模型。'); return false }
    }
    if (target.source === 'manual') {
      const issue = manualKeyIssue(target.secret, strictKeyFormat)
      if (issue) { setSecretError(issue); return false }
      if (target.validatedSecret !== target.secret || !detected.includes(target.model)) { setError('请先检测该密钥的可用模型，再选择模型并保存。'); return false }
    }
    if (target.source === 'deepseek') {
      const issue = deepSeekSecretIssue(target.secret)
      if (issue) { setSecretError(issue); return false }
      if (!isDeepSeekCodexModel(target.model)) { setError('请选择默认模型。'); return false }
    }
    setError('')
    return true
  }
  // 自动准备的密钥要先写进配置才有模型可查。以前让用户「先保存、再打开、再检测」，
  // 这里一步做完：保存（merge）后留在对话框里，用刚写好的配置列出模型。
  async function saveAndDetectModels() {
    if (locked.current || !usingAutomaticKey || !readyToSave(draft, models)) return
    locked.current = true
    const id = request.begin()
    setModelsDetected(false)
    setBusy('检测并保存'); setError(''); setWarning(''); setNotice('')
    let saved = false
    try {
      const outcome = await api.configureManaged(tool, draft.model || undefined, 'merge')
      if (outcome.failed.length) throw new Error(outcome.failed.map((item) => item.message).join('；'))
      if (!outcome.configured.includes(provider)) throw new Error('工具未返回配置写入结果，请重新检测后重试。')
      saved = true
      onKeyWritten?.(tool)
      const markerWarning = applyManualSourceMarker(sourceStorage, native.baseUrl, provider, false)
      if (!active.current) return
      // 首页状态刷新失败不影响已经写好的配置，模型照样检测。主进程可能因为分组里
      // 没有所选模型而换了一个，以实际写进去的为准，别让下拉框和配置文件对不上。
      await onRefresh().catch(() => undefined)
      const latest = await api.readConfig().catch(() => null)
      const savedModel = latest?.providers[provider].model || draft.model
      if (!active.current) return
      const savedDraft = { ...draft, model: savedModel, dirty: false }
      setEdited(savedDraft)
      const result = offeredModels(await api.configuredModels(tool))
      if (!active.current || !id()) return
      setModels(result)
      setModelsDetected(true)
      const suggested = result.includes(savedModel) ? savedModel : resolveDefaultCliModel(provider, result, savedModel, modelHints) ?? ''
      if (suggested && suggested !== savedModel) setEdited({ ...savedDraft, model: suggested, dirty: true })
      if (markerWarning) setWarning(markerWarning)
      setNotice('密钥已准备并保存。如需更换模型，请在上方选择后点击「保存配置」。')
    } catch (cause) {
      if (!active.current || !id()) return
      // 写进去了就要说清楚，否则用户会以为什么都没改、再去点一遍。
      setError(saved ? `配置已保存，但模型列表暂时无法获取：${errorMessage(cause, '请稍后重试')}` : failureWithDetail(cause, '检测并保存失败'))
    }
    finally { locked.current = false; if (active.current) setBusy('') }
  }
  // 小白分不清「只更新」和「重置」，保存默认就是只改账号、密钥和模型（merge）；
  // 重置收进「高级」，仍要再点一次确认。两条路都由主进程先备份再两阶段写入（I9）。
  function commit(mode: 'merge' | 'reset', target: ConfigDraft) {
    const chosen = keys.find((key) => String(key.id) === target.keyId && key.status === 1)
    void run('保存配置', async () => {
      let markerWarning = ''
      let keyWritten = true
      let askCommandConfirmation = false
      if (target.source === 'official') {
        askCommandConfirmation = (await api.official(tool, mode)).askCommandConfirmation === true
        markerWarning = applyManualSourceMarker(sourceStorage, native.baseUrl, provider, false)
      }
      else if (target.source === 'manual') {
        await api.saveManual({ provider, apiKey: target.secret, model: target.model, mode })
        markerWarning = applyManualSourceMarker(sourceStorage, native.baseUrl, provider, true)
      }
      else if (target.source === 'deepseek') {
        if (!isDeepSeekCodexModel(target.model)) throw new Error('请选择默认模型。')
        // 主进程保存前还会再问 DeepSeek 一次：没过的照那五句说，配置一点没动。
        try { await api.saveDeepSeek({ apiKey: target.secret, model: target.model, mode }) }
        catch (cause) { if (active.current && showDeepSeekFailure(cause)) return; throw cause }
        // DeepSeek 开放平台不靠本机的「手动」标记认（主进程按地址认），顺手清掉，免得切回当前账号时被认成手填。
        markerWarning = applyManualSourceMarker(sourceStorage, native.baseUrl, provider, false)
        // 空着 = 沿用原来那把，没换密钥。
        keyWritten = Boolean(target.secret.trim())
      }
      else if (target.keyId === CURRENT_KEY) {
        // Empty is the main-process reuse sentinel. It never reveals or
        // replaces the local key and must not mark its source as manual.
        await api.saveManual({ provider, apiKey: '', model: target.model, mode })
        keyWritten = false
      }
      else if (chosen) {
        await api.saveAccountKey({ provider, keyId: chosen.id, model: target.model, mode })
        markerWarning = applyManualSourceMarker(sourceStorage, native.baseUrl, provider, false)
      }
      else if (target.keyId === AUTOMATIC_KEY) {
        const result = await api.configureManaged(tool, target.model || undefined, mode)
        if (result.failed.length) throw new Error(result.failed.map((item) => item.message).join('；'))
        if (!result.configured.includes(provider)) throw new Error('工具未返回配置写入结果，请重新检测后重试。')
        markerWarning = applyManualSourceMarker(sourceStorage, native.baseUrl, provider, false)
      }
      else throw new Error('请选择要保存的密钥。')
      if (keyWritten) onKeyWritten?.(tool)
      if (!active.current) return
      // The host has committed the write. Close through the owner so feedback
      // survives this dialog's unmount; a later refresh cannot undo that save.
      onSaved(markerWarning || undefined, mode === 'reset' ? 'reset' : target.source === 'official' && currentSource !== 'official' ? 'official' : 'saved', askCommandConfirmation)
    })
  }
  function requestReset() {
    if (readyToSave(draft, models)) setResetAsk(true)
  }
  // 「界面语言与文件夹权限」头一次展开时替用户读一次，原来要点「检查中文界面」才知道。
  // 只读不改，也不锁窗口；读不到的那一半照旧能点。
  function loadDesktopState() {
    if (desktopLoaded.current) return
    desktopLoaded.current = true
    void api.getLocale().then((value) => {
      if (!active.current) return
      setLocale(value)
      if (value.error) setLocaleText(value.error)
      else if (!value.installed || !value.chineseResources.available) setLocaleText(describeChineseLocale(value, os))
    }, (cause) => { if (active.current) setLocaleText(errorMessage(cause)) })
    void api.getPermissions().then((value) => { if (active.current) setPermission(value) }, () => undefined)
  }
  function changeLocale(value: string) {
    if (value !== 'zh-CN' && value !== 'system') return
    void run(value === 'zh-CN' ? '启用中文界面' : '跟随系统语言', async () => {
      setLocaleText('')
      const result = await api.setLocale(value)
      if (result.error) throw new Error(result.error)
      if (!active.current) return
      setLocale(result)
      if (value === 'zh-CN' && result.warning) setWarning(result.warning)
      else setLocaleText(describeChineseLocaleResult(result, os))
    })
  }
  function copyPath(path: string) {
    const copied = navigator.clipboard?.writeText ? navigator.clipboard.writeText(path) : Promise.reject(new Error('clipboard unavailable'))
    void copied.then(() => toast.show('路径已复制', 'ok'), () => toast.show('复制失败，请手动选中此行文字复制。', 'warn'))
  }
  const officialName = officialAccountNames[provider] ?? '官方账号'
  const officialEmail = native.officialAccountEmail
  const officialPlan = native.officialAccountPlan
  const officialLogin = officialEmail ? true : provider === 'claude' ? native.officialLoginPresent ?? null : provider === 'codex' && native.codexAuthMode === 'chatgpt'
  const officialStatus = officialLogin === null ? '登录状态未确认' : officialLogin ? '已登录' : '待登录'
  // 官方来源仍然可选,但它的限制要跟选项一起出现,而不是等用户选完再弹窗。
  const officialNote = definition.sources.includes('official') ? officialAccountNotes[provider] : null
  const sourceCards: RadioCardOption[] = [
    { value: 'account', label: '当前账号', badge: <Pill tone="accent">推荐</Pill>, description: '按用量从当前账号扣费', testId: 'tool-source-account' },
    ...(definition.sources.includes('official') ? [{ value: 'official', label: officialName, description: officialLogin ? officialPlan ? `已登录 ${officialPlan}` : '已登录' : '使用您的官方订阅', testId: 'tool-source-official' }] : []),
    { value: 'manual', label: '手动填写密钥', description: '粘贴星芒创建的密钥', testId: 'tool-manual-key' },
    ...(offersDeepSeek ? [{ value: 'deepseek', label: 'DeepSeek 开放平台', description: '使用您在 DeepSeek 开放平台创建的密钥，费用由 DeepSeek 结算', testId: 'tool-source-deepseek' }] : []),
  ]
  const keyDescription = draft.source === 'manual'
    ? { name: '手动填写', group: '分组未确认', preview: manualKeyPreview(draft.secret) }
    : usingCurrentKey
      ? { name: metadata?.current.name || '名称未确认', group: metadata?.current.group || '分组未确认', preview: metadata?.current.preview || native.apiKeyPreview || '密钥预览未提供' }
      : usingAutomaticKey
        ? { name: metadata?.automatic.name || (!signedIn ? '登录后读取' : metadataError ? '暂未获取' : '正在读取'), group: metadata?.automatic.group || '分组尚未获取', preview: '保存时自动准备' }
        : { name: selectedKey?.name || '密钥已不可用', group: selectedKey?.group || '分组未确认', preview: selectedKey?.maskedKey || '密钥预览未提供' }
  const automaticLabel = !signedIn ? '自动准备 · 登录后读取账号信息' : metadata
    ? '自动准备（推荐）'
    : metadataError ? '自动准备 · 账号信息暂时无法获取' : '自动准备 · 正在读取账号信息'
  const keyOptions: PickerOption[] = [
    // 别的站的 Key 不给「保持当前」：选了也存不进去（主进程报「属于其他账号」）。
    ...((native.hasApiKey && native.matchesRelay) || usingCurrentKey ? [{ value: CURRENT_KEY, label: currentKeyLabel(metadata, native.apiKeyPreview), disabled: !native.hasApiKey || !native.matchesRelay }] : []),
    { value: AUTOMATIC_KEY, label: automaticLabel, description: '保存时自动准备密钥，无需手动创建', disabled: !metadata || metadataLoading || Boolean(metadataError) },
    ...listedAccountKeys(keys, draft.keyId, usableGroups).map((key) => ({ value: String(key.id), label: key.name || key.maskedKey || '密钥预览未提供', description: accountKeyDescription(key) })),
    ...(!usingCurrentKey && !usingAutomaticKey && !selectedKey ? [{ value: draft.keyId, label: '所选密钥已不可用，请重新选择', disabled: true }] : []),
  ]
  const detectedForDraft = modelsDetected && (draft.source !== 'manual' || draft.validatedSecret === draft.secret)
  const detecting = busy === '检测模型' || autoDetect !== null
  const modelCount = new Set(models.filter(Boolean)).size
  const settledSource = currentSource === 'account' || currentSource === 'official' || currentSource === 'manual' || currentSource === 'deepseek'
  // 没改动、来源也清楚的，底栏就是「完成」：点了只是关上，不再写一遍。工具里还没配模型、
  // 下拉框先替他填了默认的那个，也算要保存的改动，否则点「完成」默认模型就没写进去。
  // 从来源菜单点「DeepSeek 开放平台」进来、还没保存过的，卡是替他选好的，不算没改动。
  const done = !draft.dirty && settledSource && draft.source === currentSource && !broken && !codexNeedsRepair(native, provider)
    && (draft.source === 'official' || draft.model === native.model)
  // 自动准备的密钥要先保存才查得到模型；已有密钥的检测没读成，可以照旧直接保存。
  // DeepSeek 开放平台没验证过的，保存时主进程先验证（底栏照旧写「检测并保存」）。
  const needsDetect = draft.source === 'deepseek' ? !deepSeekVerified
    : draft.source !== 'official' && draft.source !== 'unknown' && !detectedForDraft
      && !(detectTried && draft.source === 'account' && !usingAutomaticKey)
  const saving = busy === '保存配置' || busy === '检测并保存'
  const needsLogin = draft.source === 'account' && !signedIn && !usingCurrentKey
  const primaryLabel = saving ? '正在保存' : done ? '完成' : needsLogin ? '登录星芒账号' : needsDetect ? '检测并保存' : '保存配置'
  function primary() {
    if (done) { onClose(); return }
    if (needsLogin) { onLogin(); return }
    if (draft.source === 'deepseek') { if (readyToSave(draft, models)) commit('merge', draft) }
    else if (draft.source === 'account' && usingAutomaticKey && needsDetect) void saveAndDetectModels()
    else if (needsDetect) void detectThenSave()
    else if (readyToSave(draft, models)) commit('merge', draft)
  }
  // 这个窗口里的动作改的都是工具的配置文件：没权限时说「写不进配置文件」，不说安装目录（已知29）。
  const errorText = typeof error === 'string' ? error : isKeyGroupRejection(error) ? null : <FailureReason error={error.message} detail={error.detail} target="config" />
  // 分组被拒时「更换可用密钥」= 换成「自动准备」：保存时替他在能用的分组里准备好。账号信息还没读到、读不到就不给按钮。
  const automaticReady = signedIn && Boolean(metadata) && !metadataLoading && !metadataError && !(draft.source === 'account' && usingAutomaticKey)
  const saveSummary = <div data-testid="tool-save-summary">{draft.source === 'official' ? <p>来源：{officialName}</p>
    : draft.source === 'deepseek' ? <><p>来源：DeepSeek 开放平台</p><p>模型：{isDeepSeekCodexModel(draft.model) ? deepSeekModelNames[draft.model] : draft.model}</p></> : <><p>密钥：{keyDescription.name}</p><p>分组：{keyDescription.group}</p><p>预览：{keyDescription.preview}</p><p>模型：{draft.model || '使用该分组默认模型'}</p></>}</div>
  const permissionText = !permission ? '' : permission.error ? permission.error
    : permission.trustLevel === 'trusted' ? 'Codex 已信任该文件夹，可直接修改其中的文件'
      : permission.trustLevel === 'untrusted' ? 'Codex 未信任该文件夹' : 'Codex 尚未对该文件夹作出选择'
  const modelField = <div className="xm-field v2-config-model">
    <div className="v2-config-model-row"><Select label="默认模型" testId="tool-default-model" value={draft.model} options={[...(!draft.model ? [{ value: '', label: '请先检测模型', disabled: true }] : []), ...modelChoices.options]} onChange={(event) => change({ model: event.target.value })} />
      {!(draft.source === 'account' && usingAutomaticKey) && <Button icon={RefreshCw} testId="tool-detect-models" loading={detecting} onClick={() => void detectModels()} disabled={draft.source === 'manual' && !draft.secret}>{detecting ? '检测中' : '检测模型'}</Button>}</div>
    {detectedForDraft && draft.model && models.includes(draft.model) && <p className="v2-ok-line" data-testid="tool-model-ok"><Check size={13} aria-hidden="true" />该密钥可用 {modelCount} 个模型，{draft.model} 可用</p>}
  </div>
  const dialogNotice = (error || warning || notice) ? <>
    {notice && <p className="v2-callout is-ok" role="status" data-testid="tool-save-detect-notice">{notice}</p>}
    {isKeyGroupRejection(error)
      ? <KeyGroupRejectedNotice failure={error} onSwitch={automaticReady ? () => change({ source: 'account', keyId: AUTOMATIC_KEY }) : undefined}
        testId="tool-key-group-rejected" switchTestId="tool-key-group-switch" />
      : error && <p className="v2-callout is-bad" role="alert">{errorText}</p>}
    {warning && <p className="v2-callout is-warn" role="status">{warning}</p>}
  </> : undefined
  return <Dialog open title={`${definition.name} 配置`} subtitle={provider === 'codex' ? 'Codex CLI 与 Codex 桌面端共用此配置，在任一端修改效果相同' : undefined} width={640}
    onClose={onClose} busy={Boolean(busy)} dirty={draft.dirty} testId="config-dialog" notice={dialogNotice}
    footer={<><span className="v2-dialog-footer-start v2-config-foot-note">{done ? '上方账号、密钥与模型未修改；下方文件夹等设置已立即生效。' : '仅修改账号、密钥和模型（修改前自动备份）；下方设置已立即生效。'}</span><DialogExitButton disabled={Boolean(busy)}>取消</DialogExitButton>
      <Button variant="primary" icon={done ? undefined : Save} loading={saving} disabled={Boolean(busy) || (!done && draft.source === 'unknown')} onClick={primary} testId="tool-save-config">{primaryLabel}</Button></>}>
    <fieldset className="v2-config-controls" disabled={Boolean(busy)}>
    {provider === 'codex' && native.workspaceModelOverride && <p className="v2-callout" data-testid="tool-project-model">上次选择的可信项目另选了模型。这里显示的是全局模型，保存不会修改项目设置。</p>}
    {/* 读不了的文件，这里改什么都存不进去（只更新会被拒），出路是「立即修复」，放在最上面先说（2026-11-18 客户在这里来回点）。 */}
    {broken && onRepair && <><p className="v2-callout is-bad" data-testid="tool-broken-config-note">{brokenConfigDetails[broken]}</p><div className="v2-inline-actions">
      <DialogExitButton variant="primary" after={() => onRepair(tool)} testId="tool-repair-config">立即修复</DialogExitButton></div></>}
    {draft.source === 'unknown' && <><p className="v2-callout is-warn" data-testid="tool-foreign-key-note">{foreignKeyKind(native, 'unknown') === 'otherAccount' ? '该密钥可能不属于当前账号，用量可能计入其他账号。' : '该工具当前使用的不是当前账号的密钥，无法在此打开。'}点击「{switchLabel}」更换为您的密钥，修改前将先备份当前设置。{provider === 'codex' || provider === 'claude' ? '切回官方账号不会启用第三方连接。要恢复原来的服务，请在配置备份中选择切换前的版本。' : ''}</p><div className="v2-inline-actions">{onSwitchAccount
      ? <Button variant="primary" icon={KeyRound} loading={busy === '改用当前账号'} onClick={() => void switchAccount()} testId="tool-switch-account">{signedIn ? switchLabel : '登录后改用我的账号'}</Button>
      : <Button onClick={() => change({ source: 'account' })}>{switchLabel}</Button>}</div></>}
      {/* 来源没确认时三张卡都不选中：一键改用当前账号最省事，没登录的人还能挑「手动填写密钥」。 */}
      <div className="xm-field"><span className="v2-field-label">用哪个账号的额度</span><RadioCards label="用哪个账号的额度" testId="tool-source" value={draft.source} options={sourceCards}
        layout={sourceCards.length > 3 ? 'grid' : 'row'} onChange={(value) => {
          if (value === 'account' || value === 'manual' || value === 'official' || value === 'deepseek') changeSource(value)
        }} />{officialNote && <p data-testid="tool-source-note">{officialNote}</p>}</div>
      {draft.source === 'unknown' ? null : draft.source === 'official' ? <><div className="v2-official-summary"><BrandIcon tool={tool} /><div><strong>{officialEmail || `使用 ${officialName}`}</strong><p>{officialLogin ? [officialPlan, '不扣当前账号余额'].filter(Boolean).join('，')
        : officialLogin === null ? `请在 ${definition.name} 中确认官方账号的登录状态` : `尚未登录。保存后请打开 ${definition.name}，按提示登录官方账号`}</p></div><Pill tone={officialLogin ? 'ok' : 'warn'}>{officialStatus}</Pill></div>
        {provider === 'codex' && officialEmail && onOfficialQuota && <div><DialogExitLink after={onOfficialQuota} testId="tool-official-quota">查看 ChatGPT 账号额度</DialogExitLink></div>}</>
      : draft.source === 'deepseek' ? <>
        <div className="v2-config-key"><Input label="DeepSeek 密钥" password mono autoComplete="off" testId="tool-deepseek-secret" value={draft.secret} error={secretError || undefined}
          onChange={(event) => change({ secret: event.target.value })} placeholder={reusableDeepSeekKey && native.apiKeyPreview ? native.apiKeyPreview : '请粘贴 DeepSeek 开放平台密钥（以 sk- 开头）'} />
          <button type="button" className="v2-link-button" data-testid="tool-deepseek-keys" onClick={() => void run('前往 DeepSeek 开放平台创建密钥', async () => { await api.openDeepSeekKeys() })}>前往 DeepSeek 开放平台创建密钥</button></div>
        <div className="xm-field v2-config-model">
          <div className="v2-config-model-row"><Select label="默认模型" testId="tool-deepseek-model" value={draft.model} options={deepSeekModelOptions} onChange={(event) => change({ model: event.target.value })} />
            <Button icon={RefreshCw} testId="tool-deepseek-verify" loading={busy === '验证密钥'} onClick={() => void verifyDeepSeek()}>{busy === '验证密钥' ? '正在验证' : '验证密钥'}</Button></div>
          {deepSeekVerified && <p className="v2-ok-line" data-testid="tool-deepseek-ok"><Check size={13} aria-hidden="true" />密钥验证通过，可使用 DeepSeek-Flash 与 DeepSeek-V4-Pro</p>}
          <p className="v2-field-note" data-testid="tool-deepseek-note">此方式不扣除当前账号余额，费用由 DeepSeek 按实际用量从您的 DeepSeek 账户扣除。</p>
        </div>
      </> : <>
        {draft.source === 'account' ? <div className="v2-config-key">
          <OptionPicker label="密钥" testId="tool-key-select" value={draft.keyId} options={keyOptions} disabled={!signedIn} onOpen={() => refreshKeyOptions()} onChange={(value) => change({ keyId: value })}
            aside={<span className="v2-option-picker-aside"><Button variant="ghost" size="sm" icon={RefreshCw} aria-label="刷新密钥" title="刷新密钥" testId="tool-key-refresh" loading={keysLoading || metadataLoading} onClick={() => refreshKeyOptions(true)} disabled={!signedIn} /><DialogExitLink after={onKeys}>管理密钥</DialogExitLink></span>} />
          {usingCurrentKey && <p className="v2-field-note" data-testid="tool-key-summary">继续使用当前密钥：{keyDescription.name} · {keyDescription.preview}</p>}
          {metadataError && <p role="alert">{metadataError}</p>}
          {keyError && <p role="alert">{keyError}</p>}</div>
          : <div className="v2-config-key"><Input label="星芒密钥" password mono autoComplete="off" testId="tool-manual-secret" value={draft.secret} error={secretError || undefined} onChange={(event) => change({ secret: event.target.value, validatedSecret: '' })}
            placeholder={native.apiKeyPreview ?? (strictKeyFormat ? '请粘贴在星芒创建的密钥，以 sk- 开头' : '请粘贴在星芒创建的密钥')} />
            {native.hasApiKey && <Button size="sm" variant="ghost" icon={Eye} onClick={() => void run('读取密钥', async () => { const secret = await api.reveal(tool); if (active.current) change({ secret, validatedSecret: '' }) })}>读取当前密钥</Button>}</div>}
        {modelField}
      </>}
    <div className="v2-config-instant">
      <div className="v2-config-divider"><span>立即生效（改完直接应用，无需保存）</span></div>
      <Input label="打开工具时进入的文件夹" readOnly mono value={config.workspace} error={config.workspace ? undefined : '请选择打开工具时进入的文件夹'}
        addon={<Button size="sm" onClick={() => void run('选择文件夹', async () => { if (await api.chooseWorkspace()) await onRefresh() })}>选择文件夹</Button>} />
    </div>
    {tool === 'codexDesktop' && <details className="v2-config-disclosure" data-testid="tool-config-language" onToggle={(event) => { if (event.currentTarget.open) loadDesktopState() }}>
      <summary><ChevronRight size={14} className="v2-config-chevron" aria-hidden="true" /><span>界面语言与文件夹权限</span>{locale?.installed && <small>{locale.configuredLocale === 'zh-CN' ? '中文界面' : '跟随系统语言'}</small>}</summary>
      <div className="v2-config-disclosure-body">
        <div className="xm-field"><span className="v2-field-label">Codex 界面语言</span><Segment label="Codex 界面语言" testId="tool-codex-language" activation="manual" value={locale?.installed ? locale.configuredLocale === 'zh-CN' ? 'zh-CN' : 'system' : ''}
          options={[{ value: 'zh-CN', label: '启用中文界面' }, { value: 'system', label: '跟随系统语言' }]} onChange={changeLocale} />
          {os === 'mac' ? <p className="v2-field-note">{macLocaleNote}</p> : <><p className="v2-field-note">中文界面仅在从星芒打开 Codex 时生效；从开始菜单或任务栏直接打开仍为英文。运行中的 Codex 将重新打开，请先保存当前工作。</p>
            <p className="v2-field-note">为使 Codex 界面显示中文，星芒每次打开 Codex 时会同时开启一个本机通道，Codex 关闭后通道随之关闭。通道开启期间，本机的其他程序和其他用户也可连接并控制 Codex。如与他人共用本机，或不希望开启该通道，请选择「跟随系统语言」。</p></>}</div>
        {localeText && <p role="status" data-testid="tool-locale-status">{localeText}</p>}
        <div className="v2-config-perm">{permission?.trustLevel === 'trusted' && <ShieldCheck size={15} aria-hidden="true" />}{permissionText && <span>{permissionText}</span>}
          <button type="button" className="v2-link-button" onClick={() => void run('查看文件夹权限', async () => { const result = await api.getPermissions(); if (active.current) setPermission(result) })}>查看文件夹权限</button>
          {permission && permission.trustLevel !== 'trusted' && <Button size="sm" onClick={() => void run('信任当前文件夹', async () => { const result = await api.trustWorkspace(); if (active.current) { setPermission(result.status); setLocaleText(describeWorkspaceTrustResult(result.changed, os)) } })}>信任当前文件夹</Button>}</div>
      </div></details>}
    <details className="v2-config-disclosure" data-testid="tool-config-advanced"><summary><ChevronRight size={14} className="v2-config-chevron" aria-hidden="true" /><span>高级</span><small>配置文件位置、重置</small></summary>
      <div className="v2-config-disclosure-body">
        {native.files.map((file) => <div className="v2-path-row" key={file.path}><code>{file.path}</code>{!file.exists && <Pill>尚未创建</Pill>}<Button variant="ghost" size="sm" icon={Copy} aria-label="复制路径" title="复制路径" onClick={() => copyPath(file.path)} /></div>)}
        <div className="v2-inline-actions"><Button size="sm" icon={FolderOpen} onClick={() => void run('打开配置文件夹', async () => { await api.openConfigDirectory(tool) })}>打开配置文件夹</Button>
          {onBackups && <DialogExitButton size="sm" icon={Archive} after={onBackups}>查看配置备份</DialogExitButton>}</div>
        {draft.source !== 'unknown' && saveSummary}
        {provider === 'codex' && <p className="v2-save-profile-note">当前账号、ChatGPT 与 DeepSeek 开放平台各自保留独立配置；切换来源时，将优先恢复该来源上次保存的自定义设置。</p>}
        {draft.source !== 'unknown' && <div className="v2-reset-box"><div><strong>重置为初始状态</strong><small>将先备份，再按上方所选账号重新生成配置，历史会话将保留。</small></div>
          {resetAsk ? <><span className="v2-reset-warn" role="status">该工具中自行修改过的设置也将重置</span><Button size="sm" onClick={() => setResetAsk(false)}>取消</Button><Button size="sm" variant="danger" testId="tool-save-reset-confirm" onClick={() => commit('reset', draft)}>确认重置</Button></>
            : <Button size="sm" variant="ghost" testId="tool-save-reset" onClick={requestReset}>重置</Button>}</div>}
      </div></details>
    </fieldset>
  </Dialog>
}
