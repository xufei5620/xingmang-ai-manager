import { useState } from 'react'
import { Button, IconButton, Segmented } from '../../ui/controls'
import { Field } from '../../ui/Field'
import { Icon } from '../../ui/Icon'
import type { AccessKeySummary } from './ApiKeysPage'
import { SettingsHeading, SettingsRow } from './SettingsLayout'
import { FailureLine } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

export type AddressKind = 'openai' | 'anthropic'

export interface AccessKeyHandlers {
  /** 点了眼睛才去要完整的，只在这个弹窗开着时留着。不给就没有眼睛，只能复制。 */
  onReveal?(id: string): Promise<{ ok: true; secret: string } | Extract<SettingsActionResult, { ok: false }>>
  /** 复制由主进程直接写剪贴板，完整的密钥不经过界面。 */
  onCopySecret(id: string): Promise<SettingsActionResult>
  onCopyAddress(kind: AddressKind): Promise<SettingsActionResult>
  onTest(id: string): Promise<{ ok: true; summary: string } | Extract<SettingsActionResult, { ok: false }>>
}

const addresses: ReadonlyArray<{ kind: AddressKind; label: string; detail: string }> = [
  { kind: 'openai', label: 'OpenAI 兼容接口', detail: '适用于多数第三方软件' },
  { kind: 'anthropic', label: 'Anthropic 兼容接口', detail: '适用于支持 Claude 的软件' },
]

interface AccessKeyDialogProps extends AccessKeyHandlers {
  accessKey: AccessKeySummary
  justCreated?: boolean
  onClose(): void
}

export function AccessKeyDialog({ accessKey, justCreated, onReveal, onCopySecret, onCopyAddress, onTest, onClose }: AccessKeyDialogProps) {
  const [secret, setSecret] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const [tested, setTested] = useState<string>()
  const { run } = useSettingsAction()

  // 提交时不把按钮置灰：灰掉会丢焦点，Esc 就关不了这个弹窗。连点由 run 挡住。
  async function submit(action: () => Promise<SettingsActionResult>) {
    setFailure(undefined)
    setTested(undefined)
    const result = await run(action)
    if (result && !result.ok) setFailure(result.message)
  }

  async function reveal(): Promise<SettingsActionResult> {
    if (!onReveal) return { ok: true }
    const result = await onReveal(accessKey.id)
    if (!result.ok) return result
    setSecret(result.secret)
    return { ok: true }
  }

  async function test(): Promise<SettingsActionResult> {
    const result = await onTest(accessKey.id)
    if (!result.ok) return result
    setTested(result.summary)
    return { ok: true }
  }

  return (
    <SettingsSubdialog
      label={justCreated ? '新建 API Key' : '接入信息'}
      width={560}
      top={186}
      className="settings-key-dialog"
      closeOnScrim={!justCreated}
      onClose={onClose}
      footer={<><Button onClick={() => void submit(test)}>测试连接</Button><span className="xm-spacer settings-key-tested" role="status">{tested}</span><Button variant="primary" onClick={onClose}>完成</Button></>}
    >
      {justCreated
        ? <div className="settings-key-created"><Icon name="circle-check" size={26} /><h2>{accessKey.name} 已创建</h2></div>
        : <h2 className="settings-key-name">{accessKey.name}</h2>}
      <SettingsHeading>接入信息</SettingsHeading>
      <div className="settings-card">
        <SettingsRow title="API Key">
          <span className="settings-value settings-mono">{secret ?? `sk-••••••••••••${accessKey.tail}`}</span>
          {onReveal && <IconButton icon={secret ? 'eye-off' : 'eye'} iconSize={17} label={secret ? '隐藏 API Key' : '显示 API Key'} title={secret ? '隐藏' : '显示'} onClick={() => secret ? setSecret(undefined) : void submit(reveal)} />}
          <IconButton icon="copy" iconSize={17} label="复制 API Key" title="复制" onClick={() => void submit(() => onCopySecret(accessKey.id))} />
        </SettingsRow>
        {addresses.map(({ kind, label, detail }) => <SettingsRow key={kind} title={label} description={detail}><Button aria-label={`复制 ${label}地址`} onClick={() => void submit(() => onCopyAddress(kind))}><Icon name="copy" size={16} />复制地址</Button></SettingsRow>)}
      </div>
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}

type QuotaMode = 'limited' | 'unlimited'
export type KeyQuota = { unlimited: false; remainingAmount: number } | { unlimited: true; remainingAmount: null }

export function readKeyQuota(mode: QuotaMode, text: string): KeyQuota | null {
  if (mode === 'unlimited') return { unlimited: true, remainingAmount: null }
  const amount = text.trim()
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(amount)) return null
  const remainingAmount = Number(amount)
  return Number.isFinite(remainingAmount) && remainingAmount > 0 ? { unlimited: false, remainingAmount } : null
}

interface KeyQuotaDialogProps {
  name: string
  current: string
  onSave(quota: KeyQuota): Promise<SettingsActionResult>
  onClose(): void
}

export function KeyQuotaDialog({ name, current, onSave, onClose }: KeyQuotaDialogProps) {
  // 当前不限额也从空金额开始，只有客户主动选择才提交不限额。
  const [mode, setMode] = useState<QuotaMode>('limited')
  const [amount, setAmount] = useState('')
  const [error, setError] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function save() {
    const quota = readKeyQuota(mode, amount)
    setFailure(undefined)
    if (!quota) {
      setError('请输入大于 0 的美元金额')
      return
    }
    const result = await run(() => onSave(quota))
    if (result?.ok) onClose()
    else if (result) setFailure(result.message)
  }

  return (
    <SettingsSubdialog
      label="改额度"
      width={520}
      top={186}
      className="settings-key-dialog"
      onClose={pending ? undefined : onClose}
      onSubmit={() => void save()}
      footer={<><Button variant="quiet" disabled={pending} onClick={onClose}>取消</Button><span className="xm-spacer" /><Button variant="primary" type="submit" disabled={pending}>{pending ? '正在保存' : '保存'}</Button></>}
    >
      <h2 className="settings-key-name">改额度</h2>
      <div className="settings-card"><SettingsRow title={name} description={current} /></div>
      <div className="settings-key-choice">
        <b>修改后还能使用</b>
        <Segmented<QuotaMode> label="额度方式" options={[{ value: 'limited', label: '指定金额' }, { value: 'unlimited', label: '不限额' }]} value={mode} onChange={(value) => {
          if (pending) return
          setMode(value)
          setError(undefined)
        }} />
      </div>
      {mode === 'limited'
        ? <Field data-autofocus icon="wallet" label="新的剩余额度（美元）" inputMode="decimal" autoComplete="off" placeholder="例如 2.50" value={amount} disabled={pending} error={error} onValueChange={(value) => {
          setAmount(value)
          setError(undefined)
        }} />
        : <p className="settings-faint">这把 API Key 将不再单独限制额度。</p>}
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}

/** 新建时能选的模型范围，由账号决定。第一个是默认。 */
export interface KeyModelScope {
  value: string
  label: string
}

/** 多到这个数以上一行放不下，改成一行一个。 */
const inlineScopeLimit = 3

export type KeyLifetime = 'forever' | '30' | '90' | '365'

export interface NewKeyRequest {
  name: string
  models: string
  lifetime: KeyLifetime
}

function ModelScopes({ scopes, value, onChange }: { scopes: ReadonlyArray<KeyModelScope> | null; value: string | undefined; onChange(value: string): void }) {
  if (!scopes) return <span className="settings-faint" role="status">正在读取</span>
  if (value === undefined) return <span className="settings-faint" role="alert">暂无可用模型</span>
  if (scopes.length <= inlineScopeLimit) return <Segmented label="可用模型" options={scopes} value={value} onChange={onChange} />
  return (
    <div className="settings-key-scopes" role="radiogroup" aria-label="可用模型">
      {scopes.map((scope) => (
        <label key={scope.value}>
          <input type="radio" name="key-models" checked={scope.value === value} onChange={() => onChange(scope.value)} />
          <span>{scope.label}</span>
        </label>
      ))}
    </div>
  )
}

interface NewKeyDialogProps extends AccessKeyHandlers {
  takenNames: ReadonlyArray<string>
  /** 还在读是 null。 */
  modelScopes: ReadonlyArray<KeyModelScope> | null
  scopeFailure?: string
  onReloadScopes?(): void
  /** 建好了但还没读到新的那一个时不给 `key`，弹窗直接关上。 */
  onCreate(request: NewKeyRequest): Promise<{ ok: true; key?: AccessKeySummary } | Extract<SettingsActionResult, { ok: false }>>
  onClose(): void
}

export function findKeyNameProblem(name: string, takenNames: ReadonlyArray<string>): string | undefined {
  const wanted = name.trim()
  if (!wanted) return '请输入名称'
  return takenNames.includes(wanted) ? '名称已存在' : undefined
}

export function NewKeyDialog({ takenNames, modelScopes, scopeFailure, onReloadScopes, onCreate, onClose, ...handlers }: NewKeyDialogProps) {
  const [name, setName] = useState('')
  const [chosenModels, setModels] = useState<string>()
  const [lifetime, setLifetime] = useState<KeyLifetime>('forever')
  const [error, setError] = useState<string>()
  const [created, setCreated] = useState<AccessKeySummary>()
  const { pending, run } = useSettingsAction()
  const models = scopeFailure || !modelScopes?.length ? undefined : chosenModels ?? modelScopes[0].value

  async function create() {
    const problem = findKeyNameProblem(name, takenNames)
    setError(problem)
    if (problem || models === undefined) return
    const result = await run(async () => {
      const outcome = await onCreate({ name: name.trim(), models, lifetime })
      if (!outcome.ok) return outcome
      if (outcome.key) setCreated(outcome.key)
      else onClose()
      return { ok: true }
    })
    if (result && !result.ok) setError(result.message)
  }

  if (created) return <AccessKeyDialog accessKey={created} justCreated {...handlers} onClose={onClose} />
  return (
    <SettingsSubdialog
      label="新建 API Key"
      width={560}
      top={186}
      className="settings-key-dialog"
      onClose={onClose}
      onSubmit={() => void create()}
      footer={<><Button variant="quiet" onClick={onClose}>取消</Button><span className="xm-spacer" /><Button variant="primary" type="submit" disabled={pending || models === undefined}>创建</Button></>}
    >
      <h2 className="settings-key-name">新建 API Key</h2>
      <Field
        data-autofocus
        icon="tag"
        label="名称"
        maxLength={24}
        autoComplete="off"
        placeholder="例如 翻译软件"
        value={name}
        error={error}
        onValueChange={(value) => {
          setName(value)
          setError(undefined)
        }}
      />
      <div className="settings-key-choice">
        <b>可用模型</b>
        {scopeFailure
          ? <div><span role="alert">{scopeFailure}</span>{onReloadScopes && <Button type="button" variant="quiet" small onClick={onReloadScopes}>重新读取</Button>}</div>
          : <ModelScopes scopes={modelScopes} value={models} onChange={setModels} />}
      </div>
      <div className="settings-key-choice"><b>有效期</b><Segmented<KeyLifetime> label="有效期" options={[{ value: 'forever', label: '永久有效' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }, { value: '365', label: '1 年' }]} value={lifetime} onChange={setLifetime} /></div>
    </SettingsSubdialog>
  )
}
