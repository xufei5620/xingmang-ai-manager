// Claude Desktop、WorkBuddy 装好以后替客户连一次账号。自动连接的写入条件由
// configure-external-tool 排到写配置的队里再核一遍，避免盖掉客户刚保存的配置。
import type { ActiveProviderId } from '../catalog'
import { isCliModelName, resolveDefaultCliModel } from '../cli-model-defaults'
import type { ActiveExternalToolId, ExternalClientConfigResult, ExternalClientStatus } from '../external-client-contract'
import type { AccountKey, AccountKeysPage, AppConfigSummary } from '../ipc-contract'

export interface ExternalConnectPorts {
  readConfig(): Promise<AppConfigSummary>
  listKeys(page: number): Promise<AccountKeysPage>
  /** 账号现在还能用的分组；读不到给 null，不因此当成一个都不能用。 */
  usableGroups(): Promise<readonly string[] | null>
  /** 替 Claude Code 签的那把叫什么、在哪个分组。 */
  claudeKey(): Promise<{ readonly name: string; readonly group: string } | null>
  listModels(credential: ExternalConnectCredential): Promise<readonly string[]>
  /** 客户在 WorkBuddy 里自己加的型号名。读不出来要抛错，不能给空的。 */
  ownModels(): Promise<readonly string[]>
  readonly onlyIfAnotherAccount?: boolean
  configure(tool: ActiveExternalToolId, input: { credential: ExternalConnectCredential; model: string; automatic?: true }): Promise<ExternalClientConfigResult | void>
}

export type ExternalConnectCredential =
  | { readonly kind: 'configured'; readonly provider: ActiveProviderId }
  | { readonly kind: 'account'; readonly keyId: number }

/** kept 是客户自己那条同名型号，added 是避开它以后另加的。 */
export interface ExternalModelAdded {
  readonly added: string
  readonly kept: string
  readonly unverified?: true
}

export type ExternalConnectOutcome = 'connected' | 'unverified' | 'no-key' | 'no-model' | 'name-taken' | 'stale' | ExternalModelAdded | Pick<ExternalClientConfigResult, 'model' | 'restartRequired'>

type ClientKey = Pick<AccountKey, 'id' | 'group' | 'name'>
type Providers = AppConfigSummary['providers']

const keyPageSize = 100
const keyPageLimit = 20

/** 从没配置过的才自动连。开着的等它退出；只有 WorkBuddy 开着也能连，它自己会读到新加的那一条。 */
export function connectsAutomatically(status: ExternalClientStatus): boolean {
  const workBuddy = status.tool === 'workbuddy'
  return status.installed && status.pristine === true && !status.usesAnotherAccount && (!status.running || workBuddy) && !status.cachedAt
    && !status.detectionError && !status.configurationError
    && (status.configurationSource === 'missing' || (workBuddy && status.configurationSource === 'other'))
}

function belongsToAccount(config: Providers[ActiveProviderId]): boolean {
  return config.hasApiKey && config.matchesRelay
    && (config.configurationOwnership === 'account' || config.configurationAccountMatched === true)
}

export function pickExternalCredential(
  tool: ActiveExternalToolId,
  providers: Providers,
  keys: readonly ClientKey[],
  claudeKey: { readonly name: string; readonly group: string } | null,
): { credential: ExternalConnectCredential; model: string } | null {
  const preferred: ActiveProviderId = tool === 'claudeDesktop' ? 'claude' : 'codex'
  // 站点对得上还不够：换过账号以后工具里可能还是上一个账号的密钥，借过来就花了别人的余额。
  const usable = ([preferred, 'codex', 'claude', 'grok'] as const)
    .filter((id, index, all) => all.indexOf(id) === index && belongsToAccount(providers[id]))
  function configured(provider: ActiveProviderId): { credential: ExternalConnectCredential; model: string } {
    const model = providers[provider].model
    return { credential: { kind: 'configured', provider }, model: tool === 'claudeDesktop' && !/claude/i.test(model) ? '' : model }
  }
  function account(key: ClientKey): { credential: ExternalConnectCredential; model: string } {
    return { credential: { kind: 'account', keyId: key.id }, model: '' }
  }
  if (usable[0] === preferred) return configured(preferred)
  if (tool === 'claudeDesktop') {
    // 先挑替 Claude Code 签的那个分组里的。只看分组名会挑到账号里最新的，它的分组可能早关了。
    const own = claudeKey
      && (keys.find(({ name, group }) => name === claudeKey.name && group === claudeKey.group) ?? keys.find(({ group }) => group === claudeKey.group))
    const key = own ?? keys.find(({ group }) => /claude/i.test(group))
    if (key) return account(key)
  }
  if (usable[0]) return configured(usable[0])
  return keys[0] ? account(keys[0]) : null
}

export function pickExternalModel(tool: ActiveExternalToolId, current: string, listed: readonly string[]): string | null {
  if (current && listed.includes(current)) return current
  if (tool !== 'claudeDesktop') return null
  return resolveDefaultCliModel('claude', listed.filter((id) => /claude/i.test(id)), current || undefined)
}

async function readEnabledKeys(ports: ExternalConnectPorts): Promise<AccountKey[]> {
  const keys: AccountKey[] = []
  for (let page = 1; page <= keyPageLimit; page += 1) {
    const listed = await ports.listKeys(page)
    keys.push(...listed.keys)
    if (listed.keys.length < keyPageSize) break
  }
  return keys.filter(({ status }) => status === 1)
}

/** `automatic` 是装好以后自己连的那一次；客户点「星芒账号」的不带，开着也照他的意思写。 */
export async function connectExternalClient(
  tool: ActiveExternalToolId,
  ports: ExternalConnectPorts,
  isCurrent: () => boolean,
  automatic: boolean,
  existingModel?: string | null,
): Promise<ExternalConnectOutcome> {
  const [config, keys, groups, claudeKey] = await Promise.all([
    ports.readConfig(),
    // 密钥列表读不到时只看工具里配着的那几把，不因此整次不连。
    readEnabledKeys(ports).catch((): AccountKey[] => []),
    ports.usableGroups().catch(() => null),
    tool === 'claudeDesktop' ? ports.claudeKey().catch(() => null) : null,
  ])
  if (!isCurrent()) return 'stale'
  const usableKeys = groups ? keys.filter(({ group }) => !group || groups.includes(group)) : keys
  const choice = pickExternalCredential(tool, config.providers, usableKeys, claudeKey)
  if (!choice) return 'no-key'
  // 确认换号必须传旧型号作为核对条件。由写入队列拿新账号的最新清单决定要不要替换，
  // 这里先挑新型号会让 WorkBuddy 找不到旧条目，也不能把两次查询之间的变化当成写入授权。
  if (!automatic && ports.onlyIfAnotherAccount && existingModel) {
    const saved = await ports.configure(tool, { credential: choice.credential, model: existingModel })
    return saved ? { model: saved.model, restartRequired: saved.restartRequired } : 'connected'
  }
  const listed = await ports.listModels(choice.credential)
  if (!isCurrent()) return 'stale'
  if (existingModel && !listed.includes(existingModel)) return 'no-model'
  // 单独装的 WorkBuddy 没有命令行工具的默认型号可沿用。只从这次选中的账号密钥能用的对话型号里挑。
  const model = existingModel || (tool === 'workbuddy' && choice.credential.kind === 'account'
    ? resolveDefaultCliModel('codex', listed.filter(isCliModelName))
    : pickExternalModel(tool, choice.model, listed))
  if (!model) return 'no-model'
  // 自动连的那一次，碰到同名的由写入那一步整笔不写。客户点「连接」时写入会按名字替换，所以在这里先避开。
  if (tool === 'workbuddy' && !automatic && !existingModel) {
    const own = new Set(await ports.ownModels())
    if (!isCurrent()) return 'stale'
    if (own.has(model)) {
      const other = resolveDefaultCliModel('codex', listed.filter(id => isCliModelName(id) && !own.has(id)))
      if (!other) return 'name-taken'
      const saved = await ports.configure(tool, { credential: choice.credential, model: other })
      return { added: other, kept: model, ...(saved?.connectionVerified === false && { unverified: true }) }
    }
  }
  const saved = await ports.configure(tool, { credential: choice.credential, model, ...(automatic ? { automatic: true as const } : {}) })
  // WorkBuddy 即使复查没通过也会保留设置。只传结论，复查详情和文件位置不进通知或自动连接日志。
  return tool === 'workbuddy' && saved?.connectionVerified === false ? 'unverified' : 'connected'
}
