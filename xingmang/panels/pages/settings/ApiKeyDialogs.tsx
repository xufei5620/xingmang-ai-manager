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
        ? <div className="settings-key-created"><Icon name="circle-check" size={26} /><h2 style={{ overflowWrap: 'anywhere' }}>{accessKey.name} 已创建</h2></div>
        : <h2 className="settings-key-name" style={{ overflowWrap: 'anywhere' }}>{accessKey.name}</h2>}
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

export interface KeyQuotaRules {
  readonly unit: number | null
  readonly historical: boolean
}

const amountRequired = '请输入大于 0 的美元金额'
const amountTooPrecise = '金额无法准确保存，请减少小数位数'

// 界面不能引用主进程的换算模块。只拆解已经通过范围校验的数字，
// 既能识别 0.00000001 转成的 1e-8，也不会把任意长度的输入交给 BigInt。
function quotaDecimal(value: number) {
  const [mantissa, exponent] = String(value).split('e-')
  const [whole, fraction = ''] = exponent
    ? ['0', '0'.repeat(Number(exponent) - 1) + mantissa.replace('.', '')]
    : mantissa.split('.')
  return { whole, fraction, digits: BigInt(whole + fraction) }
}

function historicalUnits(value: number | null | undefined): bigint | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1e12) return null
  const { digits, fraction } = quotaDecimal(value)
  return fraction.length > 8 ? null : digits * 10n ** BigInt(8 - fraction.length)
}

function inspectKeyQuota(mode: QuotaMode, text: string, rules?: KeyQuotaRules, usedAmount?: number | null): KeyQuota | string {
  if (mode === 'unlimited') return { unlimited: true, remainingAmount: null }
  const used = rules?.historical ? historicalUnits(usedAmount) : null
  if (rules?.historical && used === null) return '未读到已用金额，请刷新列表后重试'
  const unit = rules?.unit ?? 0
  if (rules && (!Number.isFinite(unit) || unit <= 0 || unit > Number.MAX_SAFE_INTEGER)) return '暂时无法读取额度设置，请刷新列表后重试'
  const amount = text.trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(amount)) return amountRequired
  const remainingAmount = Number(amount)
  if (!Number.isFinite(remainingAmount) || remainingAmount <= 0) return amountRequired
  if (!rules) return { unlimited: false, remainingAmount }
  if (!rules.historical && remainingAmount > 1_000_000_000) return '剩余额度不能超过 10 亿美元'
  if (remainingAmount > Number.MAX_SAFE_INTEGER) return '金额过大，请降低额度'

  // 传给主进程的是数字，不能让 Number() 悄悄改掉客户填的有效数字。
  const [whole, fraction = ''] = amount.split('.')
  if (rules.historical && /[1-9]/.test(fraction.slice(8))) return '金额最多支持 8 位小数'
  const dollars = quotaDecimal(remainingAmount)
  if ((whole.replace(/^0+/, '') || '0') !== dollars.whole || !fraction.startsWith(dollars.fraction)
    || /[1-9]/.test(fraction.slice(dollars.fraction.length))) return amountTooPrecise

  if (used !== null) {
    const remaining = historicalUnits(remainingAmount)
    if (remaining === null || remaining + used >= 10n ** 20n) return '已用金额与剩余额度之和须小于 1 万亿美元'
    const total = remaining + used
    if (historicalUnits(Number(`${total}e-8`)) !== total) return amountTooPrecise
  } else {
    const ratio = quotaDecimal(unit)
    const divisor = 10n ** BigInt(dollars.fraction.length + ratio.fraction.length)
    const quota = (dollars.digits * ratio.digits + divisor / 2n) / divisor
    if (quota === 0n) return '金额过小，请调高金额'
    if (quota > BigInt(Number.MAX_SAFE_INTEGER)) return '金额过大，请降低金额'
  }
  return { unlimited: false, remainingAmount }
}

export function readKeyQuota(mode: QuotaMode, text: string, rules?: KeyQuotaRules, usedAmount?: number | null): KeyQuota | null {
  const result = inspectKeyQuota(mode, text, rules, usedAmount)
  return typeof result === 'string' ? null : result
}

interface KeyQuotaDialogProps {
  name: string
  current: string
  rules?: KeyQuotaRules
  usedAmount?: number | null
  onSave(quota: KeyQuota): Promise<SettingsActionResult>
  onClose(): void
}

export function KeyQuotaDialog({ name, current, rules, usedAmount, onSave, onClose }: KeyQuotaDialogProps) {
  // 当前不限额也从空金额开始，只有客户主动选择才提交不限额。
  const [mode, setMode] = useState<QuotaMode>('limited')
  const [amount, setAmount] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const quota = inspectKeyQuota(mode, amount, rules, usedAmount)
  const error = typeof quota === 'string' && (amount || submitted || quota !== amountRequired) ? quota : undefined
  const hint = rules?.historical ? '最多 8 位小数，已用金额与剩余额度之和须小于 1 万亿美元' : '请输入这把 API Key 还能用多少美元'

  async function save() {
    setFailure(undefined)
    if (typeof quota === 'string') {
      setSubmitted(true)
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
          setSubmitted(false)
          setFailure(undefined)
        }} />
      </div>
      {mode === 'limited'
        ? <Field
            data-autofocus
            icon="wallet"
            label="新的剩余额度（美元）"
            inputMode="decimal"
            autoComplete="off"
            placeholder="例如 2.50"
            value={amount}
            disabled={pending}
            error={error}
            feedback={rules ? { kind: 'info', content: hint } : undefined}
            onValueChange={(value) => {
              setAmount(value)
              setFailure(undefined)
            }}
          />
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
  historical?: boolean
  /** 还在读是 null。 */
  modelScopes: ReadonlyArray<KeyModelScope> | null
  scopeFailure?: string
  onReloadScopes?(): void
  /** 建好了但还没读到新的那一个时不给 `key`，弹窗直接关上。 */
  onCreate(request: NewKeyRequest): Promise<{ ok: true; key?: AccessKeySummary } | Extract<SettingsActionResult, { ok: false }>>
  onClose(): void
}

export function findKeyNameProblem(name: string, takenNames: ReadonlyArray<string>, historical?: boolean): string | undefined {
  const wanted = name.trim()
  if (!wanted) return '请输入名称'
  // 主站按 UTF-8 字节计，历史站和接入桥按字符串长度计。不能用 maxLength，粘贴时会截成另一个名字。
  if (historical !== false && wanted.length > 100) return '名称过长，最多 100 个字符，部分表情占 2 个字符。'
  if (!historical && (wanted.length > 50 || new TextEncoder().encode(wanted).length > 50)) {
    // 新建可以先于列表打开。两站都能接受的短名照常用，较长的等读到账号规则后再判断。
    if (historical === undefined) return '暂未读到名称长度限制，请等列表加载后再试。'
    return '名称过长，中文最多 16 个字，英文和数字最多 50 个。'
  }
  return takenNames.includes(wanted) ? '名称已存在' : undefined
}

export function NewKeyDialog({ takenNames, historical, modelScopes, scopeFailure, onReloadScopes, onCreate, onClose, ...handlers }: NewKeyDialogProps) {
  const [name, setName] = useState('')
  const [chosenModels, setModels] = useState<string>()
  const [lifetime, setLifetime] = useState<KeyLifetime>('forever')
  const [error, setError] = useState<string>()
  const [created, setCreated] = useState<AccessKeySummary>()
  const { pending, run } = useSettingsAction()
  const models = scopeFailure || !modelScopes?.length ? undefined : chosenModels ?? modelScopes[0].value
  const problem = findKeyNameProblem(name, takenNames, historical)
  const nameError = name.trim() ? problem : undefined

  async function create() {
    if (pending || nameError) return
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
      onClose={pending ? undefined : onClose}
      onSubmit={() => void create()}
      footer={<>
        <Button variant="quiet" disabled={pending} onClick={onClose}>取消</Button>
        <span className="xm-spacer" />
        <Button variant="primary" type="submit" disabled={pending || models === undefined || !!nameError}>{pending ? '正在创建' : '创建'}</Button>
      </>}
    >
      <h2 className="settings-key-name">新建 API Key</h2>
      <Field
        data-autofocus
        icon="tag"
        label="名称"
        disabled={pending}
        autoComplete="off"
        placeholder="例如 翻译软件"
        value={name}
        error={error ?? (pending ? undefined : nameError)}
        onValueChange={(value) => {
          setName(value)
          setError(undefined)
        }}
      />
      <fieldset disabled={pending} style={{ display: 'contents' }}>
        <div className="settings-key-choice">
          <b>可用模型</b>
          {scopeFailure
            ? <div><span role="alert">{scopeFailure}</span>{onReloadScopes && <Button type="button" variant="quiet" small onClick={onReloadScopes}>重新读取</Button>}</div>
            : <ModelScopes scopes={modelScopes} value={models} onChange={setModels} />}
        </div>
        <div className="settings-key-choice"><b>有效期</b><Segmented<KeyLifetime> label="有效期" options={[{ value: 'forever', label: '永久有效' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }, { value: '365', label: '1 年' }]} value={lifetime} onChange={setLifetime} /></div>
      </fieldset>
    </SettingsSubdialog>
  )
}
