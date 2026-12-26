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
  /** 点了眼睛才去要完整的，只在这个弹窗开着时留着。 */
  onReveal(id: string): Promise<{ ok: true; secret: string } | Extract<SettingsActionResult, { ok: false }>>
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
  const { pending, run } = useSettingsAction()

  async function submit(action: () => Promise<SettingsActionResult>) {
    setFailure(undefined)
    setTested(undefined)
    const result = await run(action)
    if (result && !result.ok) setFailure(result.message)
  }

  async function reveal(): Promise<SettingsActionResult> {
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
      footer={<><Button disabled={pending} onClick={() => void submit(test)}>测试连接</Button><span className="xm-spacer settings-key-tested" role="status">{tested}</span><Button variant="primary" onClick={onClose}>完成</Button></>}
    >
      {justCreated
        ? <div className="settings-key-created"><Icon name="circle-check" size={26} /><h2>{accessKey.name} 已创建</h2></div>
        : <h2 className="settings-key-name">{accessKey.name}</h2>}
      <SettingsHeading>接入信息</SettingsHeading>
      <div className="settings-card">
        <SettingsRow title="API Key">
          <span className="settings-value settings-mono">{secret ?? `sk-••••••••••••${accessKey.tail}`}</span>
          <IconButton icon={secret ? 'eye-off' : 'eye'} iconSize={17} label={secret ? '隐藏 API Key' : '显示 API Key'} title={secret ? '隐藏' : '显示'} disabled={pending} onClick={() => secret ? setSecret(undefined) : void submit(reveal)} />
          <IconButton icon="copy" iconSize={17} label="复制 API Key" title="复制" disabled={pending} onClick={() => void submit(() => onCopySecret(accessKey.id))} />
        </SettingsRow>
        {addresses.map(({ kind, label, detail }) => <SettingsRow key={kind} title={label} description={detail}><Button disabled={pending} aria-label={`复制 ${label}地址`} onClick={() => void submit(() => onCopyAddress(kind))}><Icon name="copy" size={16} />复制地址</Button></SettingsRow>)}
      </div>
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}

export type KeyModels = 'all' | 'text' | 'media'
export type KeyLifetime = 'forever' | '30' | '90' | '365'

export interface NewKeyRequest {
  name: string
  models: KeyModels
  lifetime: KeyLifetime
}

interface NewKeyDialogProps extends AccessKeyHandlers {
  takenNames: ReadonlyArray<string>
  onCreate(request: NewKeyRequest): Promise<{ ok: true; key: AccessKeySummary } | Extract<SettingsActionResult, { ok: false }>>
  onClose(): void
}

export function findKeyNameProblem(name: string, takenNames: ReadonlyArray<string>): string | undefined {
  const wanted = name.trim()
  if (!wanted) return '请输入名称'
  return takenNames.includes(wanted) ? '名称已存在' : undefined
}

export function NewKeyDialog({ takenNames, onCreate, onClose, ...handlers }: NewKeyDialogProps) {
  const [name, setName] = useState('')
  const [models, setModels] = useState<KeyModels>('all')
  const [lifetime, setLifetime] = useState<KeyLifetime>('forever')
  const [error, setError] = useState<string>()
  const [created, setCreated] = useState<AccessKeySummary>()
  const { pending, run } = useSettingsAction()

  async function create() {
    const problem = findKeyNameProblem(name, takenNames)
    setError(problem)
    if (problem) return
    const result = await run(async () => {
      const outcome = await onCreate({ name: name.trim(), models, lifetime })
      if (!outcome.ok) return outcome
      setCreated(outcome.key)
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
      footer={<><Button variant="quiet" onClick={onClose}>取消</Button><span className="xm-spacer" /><Button variant="primary" type="submit" disabled={pending}>创建</Button></>}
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
      <div className="settings-key-choice"><b>可用模型</b><Segmented<KeyModels> label="可用模型" options={[{ value: 'all', label: '全部模型' }, { value: 'text', label: '仅文本模型' }, { value: 'media', label: '仅图片与视频' }]} value={models} onChange={setModels} /></div>
      <div className="settings-key-choice"><b>有效期</b><Segmented<KeyLifetime> label="有效期" options={[{ value: 'forever', label: '永久有效' }, { value: '30', label: '30 天' }, { value: '90', label: '90 天' }, { value: '365', label: '1 年' }]} value={lifetime} onChange={setLifetime} /></div>
    </SettingsSubdialog>
  )
}
