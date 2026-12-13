import { useEffect, useRef, useState } from 'react'
import { accountScope, sessionRestoring } from '../../account-context'
import { useLatestRequest } from '../../latest-request'
import { Check, RefreshCw, Save } from 'lucide-react'
import type { AccountKey, AccountKeyOptions, AppConfigSummary, ExternalClientConfigResult, ExternalClientCredential, ExternalToolId, ProviderId, XingmangApi } from '../../../../electron/ipc-contract'
import { BrandIcon, Button, Dialog, Input, Notice, Select, useToast } from '../../ui'
import { clientConnections, clientKeySources } from '../../registry/clients'
import { connectionCheckView } from './connection-check'
import { accountKeyListFailureText, externalClientConnectedText, externalClientSavedTone } from './external-client-notice'
import { accountKeyDescription, keysInUsableGroups, manualKeyIssue, readAllAccountKeys } from './key-selection'
import { alternativeClientSource, configuredKeySources, configuredSourceModel, detectedClientModel, initialClientSource } from './external-client-defaults'
import { isKeyGroupRejection, KeyGroupRejectedNotice, modelCheckFailure, type KeyGroupRejection } from './key-group-rejection'
import { DialogExitButton } from './dialog-parts'
import { OptionPicker, type PickerOption } from './OptionPicker'
import { beginBusinessOperation, errorMessage } from '../../business-common'

// 选模型之前要知道的那一句，放在最上面（v4 原型）。Claude Desktop 第一次用、每次自己升级以后都要从官网下组件，
// 国内直连下不动。以前从星芒点「打开」时会在后台替他连上加速（#1373）；网络加速 2026-10-30 下线以后不再连，
// 这句改成实话（yoyo 10-31 回「检查改」）。
const clientHints: Record<ExternalToolId, string> = {
  claudeDesktop: '保存后请完全退出并重新打开 Claude Desktop。首次使用及每次自动升级后，需从 Claude 官网下载组件（最大 1.6GB），本机须能连接 Claude 官网。',
  workbuddy: '请选择支持调用工具的模型，保存后在 WorkBuddy 的模型列表中选择该模型。首次打开可能还需登录腾讯账号。',
  opencode: '命令行版与桌面版共用此配置。',
}

// 从星芒点「打开」时先替它放好聊天和 Code 要用的 Claude Code 程序（Windows 从 npm 镜像，electron/claude-desktop-code-seed.ts；
// Mac 从星芒下载站，claude-desktop-mac-code-seed.ts）；Cowork 的工作区在装好、开机、点「打开」时从下载站在后台放好
// （claude-desktop-workspace-seed.ts）。字是 yoyo 2026-11-20 回「工作区改」批的。
const claudeDesktopSeededHint = '保存后请完全退出并重新打开 Claude Desktop。从星芒点击「打开」时，星芒会预先准备聊天和 Code 所需程序，并在后台自动下载 Cowork 所需工作区（约 1.3GB），均无需连接 Claude 官网。'

/** 配置框最上面那一句。codeSeeded：这台电脑上从星芒打开 Claude Desktop 前会先替它放程序和工作区（Windows、Mac）。 */
export function externalClientHint(tool: ExternalToolId, codeSeeded: boolean): string {
  return tool === 'claudeDesktop' && codeSeeded ? claudeDesktopSeededHint : clientHints[tool]
}

export function ExternalClientDialog({ api, tool, signedIn, ready = false, version = null, strictKeyFormat = false, liveConfig = null, codeSeeded = false, onClose, onSaved }: {
  api: XingmangApi
  tool: ExternalToolId
  signedIn: boolean
  /** 首页这一行已经连好：标题写「{名称} 配置」，没连好写「连接 {名称}」。缺省 = 没连好。 */
  ready?: boolean
  /** 首页识别到的版本号，写在名称旁边；没识别到就不写。 */
  version?: string | null
  /** 同配置弹窗：只有星芒的密钥确定是 sk- 开头。缺省 = 只拦空的。 */
  strictKeyFormat?: boolean
  /**
   * 首页最新读到的工具配置。弹窗还没动过（没换密钥、没检测、没保存）时跟着它重挑默认：刚装好的
   * Claude Code 常常是弹窗打开以后才写好密钥。缺省 = 只在打开时读一次。
   */
  liveConfig?: AppConfigSummary | null
  /** 这台电脑上从星芒打开 Claude Desktop 前会先替它放好 Claude Code 程序和工作区（Windows、Mac）。缺省 = 不会，照旧说要连官网。 */
  codeSeeded?: boolean
  onClose(): void
  onSaved(): void
}) {
  const definition = clientConnections.find((entry) => entry.id === tool)!
  const [config, setConfig] = useState<AppConfigSummary | null>(null)
  const [keys, setKeys] = useState<AccountKey[]>([])
  // 星芒替 Claude Code 签密钥用的名字和分组：Claude Desktop 默认先挑这个分组里的那把。只有 Claude Desktop 读。
  const [claudeCodeKey, setClaudeCodeKey] = useState<AccountKeyOptions['automatic'] | null>(null)
  const [source, setSource] = useState('manual')
  const [secret, setSecret] = useState('')
  const [secretError, setSecretError] = useState('')
  const [model, setModel] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [protocol, setProtocol] = useState<'responses' | 'chat-completions'>('responses')
  const [busy, setBusy] = useState('load')
  const [error, setError] = useState<string | KeyGroupRejection>('')
  const [keyError, setKeyError] = useState('')
  const [dirty, setDirty] = useState(false)
  const [result, setResult] = useState<ExternalClientConfigResult | null>(null)
  // 「检测并保存」检测完了但替客户挑不了模型，停在这里还没保存：说一句，焦点放到「默认模型」上（#1104 第 6 条）。
  const [pickModel, setPickModel] = useState(false)
  const [menuConsent, setMenuConsent] = useState(false)
  const request = useLatestRequest()
  useEffect(() => {
    setMenuConsent(false)
  }, [tool, source, secret, model, liveConfig])
  useEffect(() => api.onAccountSessionChanged(() => {
    request.invalidate()
    setMenuConsent(false)
    setModels([])
    setResult(null)
  }), [api, request])
  const modelField = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  const lock = useRef(false)
  const openedWith = useRef(liveConfig)
  const toast = useToast()
  useEffect(() => {
    let current = true
    alive.current = true
    // 能用的分组、Claude Code 那把的分组没读到，都退回旧挑法：照旧全列、只按分组名挑，不因此拦着不让连。
    void Promise.allSettled([
      api.getConfig(),
      signedIn ? readAllAccountKeys((query) => api.getAccountKeys(query)) : Promise.resolve({ keys: [] as AccountKey[] }),
      signedIn ? api.getAccountUsableGroups() : Promise.resolve(null),
      signedIn && tool === 'claudeDesktop' ? api.getAccountKeyOptions('claude') : Promise.resolve(null),
    ]).then(([configResult, keyResult, groupResult, claudeCodeResult]) => {
      if (!current || !alive.current) return
      const usableGroups = groupResult.status === 'fulfilled' && groupResult.value ? groupResult.value.map((group) => group.name) : null
      const availableKeys = keyResult.status === 'fulfilled'
        ? keysInUsableGroups(keyResult.value.keys.filter((key) => key.status === 1), usableGroups)
        : []
      const claudeCode = claudeCodeResult.status === 'fulfilled' ? claudeCodeResult.value?.automatic ?? null : null
      setKeys(availableKeys)
      setClaudeCodeKey(claudeCode)
      if (keyResult.status === 'rejected') setKeyError(errorMessage(keyResult.reason))
      const providers = configResult.status === 'fulfilled' ? configResult.value.providers : null
      const initial = initialClientSource(tool, definition.preferredProvider, clientKeySources, providers, availableKeys, claudeCode)
      setSource(initial)
      setModel(configuredSourceModel(tool, initial, providers))
      if (configResult.status === 'fulfilled') setConfig(configResult.value)
      else setError(errorMessage(configResult.reason))
      setBusy('')
    })
    return () => { current = false; alive.current = false }
  }, [api, signedIn, tool, definition.preferredProvider])
  // 打开时读到的那份可能晚了一步：0.2.19 测试包里 Claude Code 还没写好密钥时点开，默认就落到了 Codex
  // 那把上（推测）。只跟打开以后首页新读到的那份；弹窗自己还在读、检测、保存时先压着，忙完再看。弹窗自己
  // 那次读要等密钥列表一起回来，常常比首页这份还旧。动过的（换了来源、检测过、保存过）不再跟。
  useEffect(() => {
    if (!liveConfig || liveConfig === openedWith.current || busy) return
    openedWith.current = liveConfig
    if (dirty || models.length || result || error) return
    const next = initialClientSource(tool, definition.preferredProvider, clientKeySources, liveConfig.providers, keys, claudeCodeKey)
    // 来源没变也重填型号：那个工具的配置可能刚换了型号（比如开机那一轮把下架的换掉）。
    setConfig(liveConfig); setSource(next); setModel(configuredSourceModel(tool, next, liveConfig.providers))
  }, [liveConfig, busy])
  // 检测时整组控件是灰的，等它放开了再把焦点挪过去。Claude Desktop 停下是因为这把密钥没有 Claude 型号，
  // 要换的是密钥，焦点不往模型那里挪。
  useEffect(() => {
    if (pickModel && !busy && tool !== 'claudeDesktop') modelField.current?.querySelector('select')?.focus()
  }, [pickModel, busy])

  // 切回自家工具那把密钥，型号也回到打开时替他填的那个；换成别的来源照旧清空，检测完再挑。
  function sourceModel(next: string): string {
    return next === `configured:${definition.preferredProvider}` ? configuredSourceModel(tool, next, config?.providers ?? null) : ''
  }
  function changeSource(next: string) {
    setSource(next); setModels([]); setModel(sourceModel(next)); setResult(null); setError(''); setSecretError(''); setDirty(true); setPickModel(false)
  }
  // 「更换可用密钥」：换过去马上再检测一次。这一刻 source、model 还没换过来，所以把新的直接交给 detect。
  function switchToUsable(next: string) {
    changeSource(next)
    void detect(next, sourceModel(next))
  }
  function credential(from = source): ExternalClientCredential {
    if (from.startsWith('configured:')) return { kind: 'configured', provider: from.slice(11) as ProviderId }
    if (from.startsWith('account:')) return { kind: 'account', keyId: Number(from.slice(8)) }
    return { kind: 'manual', apiKey: secret.trim() }
  }
  /** 列出这把密钥能用的模型。kept = 拿得准替用户选的那个，拿不准是 null，让他自己挑。 */
  async function detect(from = source, current = model): Promise<{ values: string[]; kept: string | null } | null> {
    if (from === 'manual') {
      const issue = manualKeyIssue(secret, strictKeyFormat)
      if (issue) { setSecretError(issue); return null }
    }
    if (lock.current) return null
    const currentRequest = request.begin()
    setMenuConsent(false)
    lock.current = true; setBusy('models'); setError(''); setResult(null); setPickModel(false)
    try {
      const selected = credential(from)
      const values = selected.kind === 'configured' ? await api.listConfiguredModels(selected.provider)
        : selected.kind === 'account' ? await api.listAccountKeyModels(selected.keyId) : await api.listModels(selected.apiKey)
      if (!alive.current || !currentRequest()) return null
      setModels(values)
      const kept = detectedClientModel(tool, current, values)
      setModel(kept ?? values[0] ?? '')
      if (!values.length) setError('该密钥无可用模型，请更换密钥后重新检测。')
      return { values, kept }
    } catch (cause) { if (alive.current && currentRequest()) { setModels([]); setError(modelCheckFailure(cause)) } return null }
    finally { lock.current = false; if (alive.current) setBusy('') }
  }
  async function save(chosen: string, list: readonly string[], testMenu = false) {
    if (lock.current || !list.includes(chosen)) return
    const currentRequest = request.begin()
    setMenuConsent(false)
    lock.current = true; setBusy('save'); setError(''); setResult(null); setPickModel(false)
    const finish = beginBusinessOperation(`配置 ${definition.name}`)
    try {
      const session = testMenu ? await api.getAccountSession() : null
      if (!alive.current || !currentRequest()) return
      if (testMenu && (!session?.authenticated || !session.account || sessionRestoring(session))) throw new Error('请登录后再确认本次实测。')
      const saved = await api.configureExternalTool(tool, {
        credential: credential(), model: chosen, ...(tool === 'opencode' ? { protocol } : {}),
        ...(session ? { modelTest: { acknowledgeBilling: true, expectedAccountScope: accountScope(session) } } : {}),
      })
      if (!alive.current || !currentRequest()) return
      setResult(saved); setDirty(false); onSaved()
      if (saved.connection && connectionCheckView(saved.connection).tone === 'ok') toast.show(externalClientConnectedText(tool, chosen), 'ok')
    } catch (cause) { if (alive.current && currentRequest()) setError(errorMessage(cause)) }
    finally { finish(); lock.current = false; if (alive.current) setBusy('') }
  }
  // 「检测并保存」：先检测，选中的型号拿得准（原来就配着的、Claude Desktop 认得出的 Claude）
  // 就接着保存；拿不准就停下让用户自己挑，按钮跟着变成「保存配置」。
  async function detectThenSave() {
    const listed = await detect()
    if (!listed || !alive.current) return
    if (listed.kept) await save(listed.kept, listed.values)
    else if (listed.values.length) setPickModel(true)
  }
  const detected = models.length > 0
  const currentSources = configuredKeySources(clientKeySources, definition.preferredProvider, config?.providers ?? null)
  const sourceOptions: PickerOption[] = [
    ...currentSources.map((entry) => ({ value: `configured:${entry.id}`, label: `使用 ${entry.name} 当前的星芒密钥` })),
    ...keys.map((key) => ({ value: `account:${key.id}`, label: key.name || key.maskedKey || '密钥预览未提供', description: accountKeyDescription(key) })),
    { value: 'manual', label: '手动填写密钥', description: '粘贴星芒创建的密钥' },
  ]
  // 保存完主进程会把刚写下去的配置回读一遍再核对一次当前账号，结论跟在同一张
  // Notice 里：0.2.8 之前这里只能说一句「未验证实际模型调用」。配置文件的位置客户用不上，
  // 收进「查看详情」，客服要时再点开（0.2.24 深查决定单 D62 第 3 条）。
  const connectionView = result?.connection ? connectionCheckView(result.connection) : null
  const usableSource = isKeyGroupRejection(error)
    ? alternativeClientSource(tool, definition.preferredProvider, clientKeySources, config?.providers ?? null, keys, claudeCodeKey, source)
    : null
  const savedDone = Boolean(result) && !dirty
  const dialogNotice = (error || result) ? <>
    {isKeyGroupRejection(error)
      ? <KeyGroupRejectedNotice failure={error} onSwitch={usableSource ? () => switchToUsable(usableSource) : undefined}
        stuckText="该密钥所属的分组在当前账号下已不可用。请在「访问密钥」中更换密钥后点击「检测模型」。"
        testId="external-client-group-rejected" switchTestId="external-client-group-switch" />
      : error && <p className="v2-callout is-bad" role="alert">{error}</p>}
    {result && <Notice tone={externalClientSavedTone(connectionView)} title="配置已保存" body={<><p>{result.message}</p>
      {connectionView
        ? <><p data-testid="external-client-connection">连接自检：{connectionView.statusLabel} · {connectionView.title}</p><p>{connectionView.body}</p></>
        : <p data-testid="external-client-connection">连接自检：本次检测未完成。配置已写入，可前往「检查」页点击「测试连接」。</p>}
      <details className="v2-client-config-path" data-testid="external-client-path"><summary>查看详情</summary><p>{result.path}</p></details>{result.backups.length > 0 && <p>已保留 {result.backups.length} 份备份。</p>}</>} testId="external-client-result" />}
  </> : undefined
  return <Dialog open title={ready ? `${definition.name} 配置` : `连接 ${definition.name}`} width={640}
    onClose={onClose} busy={Boolean(busy)} dirty={dirty} testId="external-client-dialog" notice={dialogNotice}
    footer={<>{!savedDone && <DialogExitButton disabled={Boolean(busy)}>取消</DialogExitButton>}<Button variant="primary" icon={savedDone ? Check : Save} loading={busy === 'save'} disabled={Boolean(busy) || (!savedDone && (detected ? !model || !models.includes(model) : source === 'manual' && !secret.trim()))}
      onClick={() => savedDone ? onClose() : void (detected ? save(model, models, tool === 'claudeDesktop' && menuConsent) : detectThenSave())} testId="external-client-save">{savedDone ? '完成并关闭' : detected ? '保存配置' : '检测并保存'}</Button></>}>
    <div className="v2-client-head"><BrandIcon tool={tool} /><strong>{definition.name}</strong>{version && <span>v{version.replace(/^v/, '')}</span>}</div>
    <p className="v2-field-note">{externalClientHint(tool, codeSeeded)}</p>
    {busy === 'load' && <p className="v2-loading-hint" role="status" data-testid="external-client-loading"><RefreshCw size={16} className="xm-spin" aria-hidden="true" /><span>正在读取工具配置与可用密钥…</span></p>}
    <fieldset className="v2-config-controls" disabled={Boolean(busy)}>
      <div className="v2-config-key"><OptionPicker label="访问密钥" value={source} options={sourceOptions} onChange={changeSource} testId="external-client-source" />
        {keyError && <p role="status">{accountKeyListFailureText(keyError)}</p>}
        {source === 'manual' && <Input label="星芒密钥" password mono autoComplete="off" value={secret} error={secretError || undefined} placeholder={strictKeyFormat ? '请粘贴在星芒创建的密钥，以 sk- 开头' : undefined}
          onChange={(event) => { setSecret(event.target.value); setSecretError(''); setModels([]); setModel(''); setResult(null); setDirty(true); setPickModel(false) }} testId="external-client-secret" />}
      </div>
      <div className="xm-field v2-config-model" ref={modelField}>
        <div className="v2-config-model-row"><Select label="默认模型" value={model} options={models.length ? models.map((id) => ({ value: id, label: id })) : [{ value: model, label: model || '请先检测该密钥的可用模型' }]} onChange={(event) => { setModel(event.target.value); setDirty(true); setResult(null); setPickModel(false) }} disabled={!models.length} testId="external-client-model" />
          <Button icon={RefreshCw} loading={busy === 'models'} disabled={source === 'manual' && !secret.trim()} onClick={() => void detect()} testId="external-client-detect">{busy === 'models' ? '检测中' : '检测模型'}</Button></div>
        {pickModel ? <p className="v2-field-note" role="status" data-testid="external-client-pick-model">{tool === 'claudeDesktop'
          ? '该密钥不含 Claude 模型，Claude Desktop 无法使用。请在「访问密钥」中更换密钥后点击「检测模型」。'
          : '尚未保存。请在「默认模型」中选择模型后点击「保存配置」。'}</p>
          : detected && models.includes(model) && <p className="v2-ok-line"><Check size={13} aria-hidden="true" />模型清单共 {new Set(models).size} 项，包含 {model}，未验证实际调用。</p>}
        {tool === 'claudeDesktop' && signedIn && detected && !savedDone && models.includes(model) &&
          <label className="v2-field-note"><input type="checkbox" data-testid="external-client-menu-consent"
            checked={menuConsent} onChange={(event) => setMenuConsent(event.target.checked)} />
            本次保存时实测并补充其他 Claude 型号（最多 7 条测试消息，可能扣费）
          </label>}
      </div>
      {tool === 'opencode' && <div className="xm-field"><Select label="模型类型" value={protocol} options={[{ value: 'responses', label: 'Codex / GPT 系列模型' }, { value: 'chat-completions', label: '其他模型' }]} onChange={(event) => { setProtocol(event.target.value as typeof protocol); setDirty(true); setResult(null) }} testId="external-client-protocol" /><p className="v2-field-note">请根据上方所选模型选择；如不确定，请选择与模型名称对应的选项。</p></div>}
    </fieldset>
  </Dialog>
}
