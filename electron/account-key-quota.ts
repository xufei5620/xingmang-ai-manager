// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

import { activeProviderIds, buildAccountKeyName, providerIds, resolveManagedCliKeyProfiles, type ProviderId } from './catalog'
import { relayQuotaFailureMessages } from './relay-quota-failure'
import { uiPageNames } from './ui-page-names'
import type { AccountKey, AccountKeyUpdateInput } from './ipc-contract'

// The two account backends record a single key's allowance in different
// units: NewAPI's remain_quota is an internal quota unit (the balance
// endpoint's quotaPerUnit is its ratio to one dollar), while the other
// backend's quota already is the dollar amount. Both conversions live here
// so no caller can forget one multiplication and hand the server a limit
// half a million times larger than the user typed.
export type AccountKeyQuotaSite = 'solov' | 'solov-api'

// Use the decimal digits carried by JSON. Multiplying as doubles can turn
// an exact half unit (0.000249 × 500000) into 124.49999999999999.
// Callers bound values below 1e21, so only small numbers use an exponent.
function quotaDecimal(value: number) {
  const [mantissa, exponent = '0'] = String(value).split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  return { digits: BigInt(whole + fraction), scale: fraction.length - Number(exponent) }
}

function roundedKeyQuota(amount: number, quotaPerUnit: number): number {
  const dollars = quotaDecimal(amount)
  const ratio = quotaDecimal(quotaPerUnit)
  const divisor = 10n ** BigInt(dollars.scale + ratio.scale)
  return Number((dollars.digits * ratio.digits + divisor / 2n) / divisor)
}

/** 用户填的金额 → 后端的额度单位;不限额时后端只看 unlimitedQuota,额度填 0。 */
export function accountKeyQuota(amount: number, quotaPerUnit: number, siteId: AccountKeyQuotaSite, unlimited: boolean): number {
  if (unlimited) return 0
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) throw new Error('请填写大于 0 的有效额度。')
  if (amount > Number.MAX_SAFE_INTEGER || (siteId === 'solov' && quotaPerUnit > Number.MAX_SAFE_INTEGER)) throw new Error('额度超出可用范围。')
  const quota = siteId === 'solov-api' ? amount : roundedKeyQuota(amount, quotaPerUnit)
  if (!Number.isFinite(quota) || quota <= 0 || quota > Number.MAX_SAFE_INTEGER) throw new Error('额度超出可用范围。')
  return quota
}

function historicalUnits(value: number): bigint | null {
  if (!Number.isFinite(value) || value < 0 || value >= 1e12) return null
  const { digits, scale } = quotaDecimal(value)
  return scale > 8 ? null : digits * 10n ** BigInt(8 - scale)
}

/** 历史账号只改额度时写回 decimal(20,8) 总额。转成 JSON 数字后也必须一位不差。 */
export function resolveHistoricalKeyTotal(remaining: number, used: number): number | null {
  const left = historicalUnits(remaining)
  const spent = historicalUnits(used)
  if (left === null || left === 0n || spent === null) return null
  const total = left + spent
  if (total >= 10n ** 20n) return null
  const quota = Number(`${total}e-8`)
  return historicalUnits(quota) === total ? quota : null
}

/** 后端的额度单位 → 用户看到的金额;后端没给可用数字时返回 null,由界面显示「暂未读到」。 */
export function accountKeyAmount(quota: number | null | undefined, quotaPerUnit: number): number | null {
  if (typeof quota !== 'number' || !Number.isFinite(quota)) return null
  if (!Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) return null
  return quota / quotaPerUnit
}

// The update endpoints replace the whole record, so the expiry has to be
// written back exactly as it was read: -1 is the server's "never expires"
// sentinel and anything else must be a positive whole second. An ISO value
// that will not parse is refused rather than silently turned into -1, which
// would quietly make a time-limited key permanent.
export function accountKeyExpiredTime(expiredAt: string | null): number {
  if (!expiredAt) return -1
  const milliseconds = Date.parse(expiredAt)
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new Error('无法识别该密钥的到期时间，请在下方密钥列表中编辑。')
  return Math.floor(milliseconds / 1000)
}

// 「按工具分账」设的上限不够这一次时 new-api 回 403「token quota is not enough」，
// Sub2API 用完回 429「API key 额度已用完」；与账号余额不足（用户额度不足 / user
// quota）是两回事：后者该去充值，前者是有人特意设的上限。只认「令牌 / token /
// key」这一级的额度字样。new-api 用到 0 之后回的是和 Key 被删一样的 401「无效的
// 令牌」，文本分不出，那一种由调用方去查 Key 列表（见 connection-check 的
// isCappedKeyUsedUp）。
const keyQuotaExhaustedPattern = /令牌额度|密钥额度|key\s*额度|token\s*quota|key\s*quota|tokenstatusexhausted/i

/** 上游报错说的是「这把 Key 自己的额度用完了」，不是 Key 失效，也不是账号没钱。 */
export function isKeyQuotaExhaustedMessage(message: string): boolean {
  return keyQuotaExhaustedPattern.test(message)
}

// 下面这几句别处要逐字比对，所以是定值，载入时就照正在用的界面定下来：desktop-entry 先定界面、再载入 main。

/**
 * 上限到了就停：签一把新 Key 会悄悄绕过这个上限，所以重签、自动换新都在这里止步，
 * 把话说给用户听。
 */
export const managedKeyQuotaExhaustedMessage = `该工具的额度已用完，软件不会自动解除限制。${uiPageNames().keys.raiseToolLimit}。`

/**
 * 工具那把 Key 在网页上停用了或到期了（0.2.24 深查 D3）：跟上限用完一样是有人特意让它停，
 * 签一把不限额、永不过期的新 Key 等于没停，所以也在这里止步。Key 被删掉、分组改名的照旧换新。
 */
export const managedKeyStoppedMessage = `该工具的密钥已停用或到期，软件不会自动更换新密钥。${uiPageNames().keys.enable}。`

/**
 * 密钥管理的「启用」（总单 Q2）停在这两处时说的话。服务端只在密钥还标着「已过期」「额度用完」时才拒绝启用；
 * 网页上停用过、到期时间或额度其实也已经没了的，它照样打开，可一用又被标回去（见 new-api-client.ts 的 enableKey）。
 * 所以这两种先说清要先改什么。「编辑」在这一行右边那颗「⋯」里。
 */
export const accountKeyEnableExpiredMessage = '该密钥已过到期时间。请先点击该行右侧的「⋯」，选择「编辑」延后到期时间，再点击「启用」。'
export const accountKeyEnableUsedUpMessage = '该密钥的额度已用完。请先点击该行右侧的「⋯」，选择「编辑」调高额度或改为「不限额度」，再点击「启用」。'

/**
 * 同一件事的历史账号版（0.2.24 Fable 复查第 2 条，yoyo 11-11 回「历史账号也停」）。网页上的叫法照
 * Wei-Shaw/sub2api 前端核过（锁定的 270eac6 和 11-11 的 main 一样）：侧栏「API 密钥」，每行
 * 「启用」「编辑」，编辑框里叫「过期时间」。到期的光点「启用」没用：后端每次用的时候还按过期时间拦
 * （APIKey.IsExpired），按时间到期的那把状态也还是「活跃」、那一行只有「禁用」，得在「编辑」里把时间往后改。
 */
export const sub2ApiManagedKeyStoppedMessage = `该工具的密钥已停用或到期，软件不会自动更换新密钥。${uiPageNames().keys.enableOnWebsite}。`

/**
 * AI 工作台聊天自己那把 Key 的上限用完了：同样停下，不去换一把不限额的。用的是
 * relay-quota-failure 里那句现成的话，聊天页认得它，会在旁边给「前往调整额度」。
 */
export const chatKeyQuotaExhaustedMessage = relayQuotaFailureMessages.keyLimit

// 翻页的安全阀：一万把 Key 已经远超正常账号，真翻到这里还没见底，多半是后端
// 分页出了问题，再翻下去只是空转。
const findKeyPageSize = 100
const findKeyPageLimit = 100

export const accountKeyListTooLongMessage = '该账号的密钥过多，未能查完整个列表，暂未处理。请在网页上删除部分不再使用的密钥后重试。'

/**
 * 按 id 在账号的密钥列表里找一把 Key，一直翻到列表见底。返回 null 只表示整张
 * 列表都翻过了、确实没有这把；没翻完就停（到了安全阀）时抛错，不返回 null——
 * 撤销那边把 null 当「没有上限可照抄」，翻不完就当没有等于把设了上限的 Key 换成
 * 不限额的。
 */
export async function findAccountKeyById<T extends { id: number }>(
  listKeys: (query: { page: number; pageSize: number }) => Promise<{ total: number; keys: readonly T[] }>,
  keyId: number,
): Promise<T | null> {
  let seen = 0
  for (let page = 1; page <= findKeyPageLimit; page++) {
    const batch = await listKeys({ page, pageSize: findKeyPageSize })
    const found = batch.keys.find((key) => key.id === keyId)
    if (found) return found
    seen += batch.keys.length
    // 按已经看到的条数判断见底，而不是 page * pageSize：后端若把每页压到比 100
    // 少，按页码乘出来的数会以为翻完了，其实后面还有。
    if (!batch.keys.length || seen >= batch.total) return null
  }
  throw new Error(accountKeyListTooLongMessage)
}

export const accountKeySearchTooLongMessage = '该账号的密钥过多，未能完整搜索。请输入更准确的名称后重新搜索，或在网页上删除部分不再使用的密钥。'

/**
 * 密钥页的搜索（#495）。两个后端的 Key 列表接口都只能按页取、不带搜索条件，
 * 以前渲染层只在当前这 20 条里筛，目标在第二页就显示「没有」。这里在主进程把
 * 整张列表翻一遍（与 findAccountKeyById 同一个安全阀），按名称和分组筛完再分页。
 * 翻不完时抛错，不返回半截结果冒充「搜完了、没有」。
 */
export async function searchAccountKeys<T extends { name: string; group: string }>(
  listKeys: (query: { page: number; pageSize: number }) => Promise<{ total: number; keys: readonly T[] }>,
  keyword: string,
  page: number,
  pageSize: number,
): Promise<{ page: number; pageSize: number; total: number; keys: T[] }> {
  const needle = keyword.trim().toLowerCase()
  const matches: T[] = []
  let seen = 0
  for (let index = 1; ; index++) {
    if (index > findKeyPageLimit) throw new Error(accountKeySearchTooLongMessage)
    const batch = await listKeys({ page: index, pageSize: findKeyPageSize })
    for (const key of batch.keys) if (`${key.name} ${key.group}`.toLowerCase().includes(needle)) matches.push(key)
    seen += batch.keys.length
    if (!batch.keys.length || seen >= batch.total) break
  }
  return { page, pageSize, total: matches.length, keys: matches.slice((page - 1) * pageSize, page * pageSize) }
}

export interface InheritedKeySettings {
  remainQuota: number
  unlimitedQuota: boolean
  expiredTime: number
}

/**
 * 撤销一把工具正在用的 Key 后，换上的新 Key 照抄它的限制：设了上限就沿用剩下的额度，
 * 设了到期时间就沿用到期时间。什么都没设（不限额、永不过期）时返回 null，照旧签。
 *
 * 上限已经用完的也照签一把，额度只给后端允许的最小值（minimumQuota），等于照样停着；
 * 不签的话这个工具在「按工具分账」里就没有 Key 可调，会一直卡住。已经到期的不签，
 * 没法签一把「已经过期」的新 Key。
 */
export function inheritedKeySettings(
  key: { remainQuota: number; unlimitedQuota: boolean; expiredAt: string | null },
  minimumQuota: number,
  nowMs = Date.now(),
): InheritedKeySettings | null {
  const expiredTime = accountKeyExpiredTime(key.expiredAt)
  if (key.unlimitedQuota && expiredTime === -1) return null
  if (expiredTime !== -1 && expiredTime * 1000 <= nowMs) throw new Error(inheritedKeyExpiredMessage)
  return {
    // 原样照抄：new-api 回的本就是整数额度单位，Sub2API 的是可带小数的金额。
    remainQuota: key.unlimitedQuota ? 0 : Math.max(Number.isFinite(key.remainQuota) ? key.remainQuota : 0, minimumQuota),
    unlimitedQuota: key.unlimitedQuota,
    expiredTime,
  }
}

/** 这把 Key 设了上限、而且一点不剩了。 */
export function isUsedUpKeyLimit(key: { remainQuota: number; unlimitedQuota: boolean }): boolean {
  return !key.unlimitedQuota && !(key.remainQuota > 0)
}

/**
 * 撤销的那把已经过了有效期（KEY-04，yoyo 2026-12-14「到期确认改」）：自动同步、「重新同步」、「重新写入密钥」都停在这句，
 * 记下的额度设置留着；只有客户在密钥页点「确认更换」（confirmExpiredReplacement）才照抄上限、去掉有效期换新。
 * 首页认这句给「前往确认」，密钥页认这句换成「确认更换」。
 */
export const inheritedKeyExpiredMessage = `原密钥已过有效期，本次未自动更换。如需继续使用，${uiPageNames().keys.confirmReplacement}。`

/** 撤销以后还没跑完的旧操作又拿这把去写工具、查型号、复制（KEY-03）。 */
export const revokedAccountKeyMessage = '该密钥已撤销，请重新选择密钥。'

export interface ManagedCliKeyLimit {
  provider: ProviderId
  /** 托管 Key 的固定名称,用来在账号的密钥列表里认出这把 Key。 */
  keyName: string
  group: string
  /** 账号里还没有这把 Key 时为 null——用户没配过这个工具。 */
  key: AccountKey | null
  unlimited: boolean
  /** 上限剩下多少(金额);不限额或后端没给数字时为 null。 */
  remaining: number | null
  /** 这把 Key 已经用掉多少(金额);后端没给数字时为 null。 */
  used: number | null
}

// The key the main process marked as the one this tool is using right now
// (managedProvider: issued by this app AND still in the tool's config) wins:
// a same-named older key would otherwise show, and take, the wrong limit.
// Without that mark, a user can also create a key by hand with the same name,
// or move the managed one to another group. Prefer the one whose group matches
// what this program provisions; otherwise take the oldest id, so two refreshes
// of the same list never resolve to two different keys.
function pickManagedKey(keys: readonly AccountKey[], provider: ProviderId, names: readonly string[], group: string): AccountKey | null {
  const inUse = keys.find((key) => key.managedProvider === provider)
  if (inUse) return inUse
  const matches = keys.filter((key) => names.includes(key.name)).sort((left, right) => left.id - right.id)
  return matches.find((key) => key.group === group) ?? matches[0] ?? null
}

/** 账号里这个工具的 Key 可能叫的名字：以前签的固定名，和 xm 站新签的「用户名-分组」（历史账号没有后者）。 */
function managedKeyNames(siteId: AccountKeyQuotaSite, provider: ProviderId, username?: string): string[] {
  const profile = resolveManagedCliKeyProfiles(siteId)[provider]
  const named = siteId !== 'solov-api' && username ? buildAccountKeyName(username, profile.group) : null
  return named ? [profile.keyName, named] : [profile.keyName]
}

export function resolveManagedCliKeyLimits(
  keys: readonly AccountKey[],
  quotaPerUnit: number,
  siteId: AccountKeyQuotaSite,
  /** 当前账号的用户名，认「用户名-分组」那几把；缺省 = 只认以前的固定名。 */
  username?: string,
): ManagedCliKeyLimit[] {
  const profiles = resolveManagedCliKeyProfiles(siteId)
  // 下线的工具（Gemini CLI）不再列一行：星芒不管它了，那把 Key 还在账号的密钥列表里。
  return activeProviderIds.map((provider) => {
    const profile = profiles[provider]
    const key = pickManagedKey(keys, provider, managedKeyNames(siteId, provider, username), profile.group)
    return {
      provider,
      keyName: profile.keyName,
      group: key?.group || profile.group,
      key,
      unlimited: key ? key.unlimitedQuota : true,
      remaining: key && !key.unlimitedQuota ? accountKeyAmount(key.remainQuota, quotaPerUnit) : null,
      used: key ? accountKeyAmount(key.usedQuota, quotaPerUnit) : null,
    }
  })
}

/**
 * 解析用户填的上限:留空 = 不限额。badInput 是数字框自己报的「打了半截数」(「-」「1e」):
 * 这时浏览器交出来的值同样是空的,不能当成留空,否则一点保存上限就被拿掉了(表单 F10-b)。
 */
export function parseManagedCliKeyLimitAmount(value: string, badInput = false): number | null {
  const text = value.trim()
  if (!text && !badInput) return null
  const amount = Number(text)
  if (badInput || !Number.isFinite(amount) || amount <= 0) throw new Error('请填写大于 0 的上限金额，留空表示不限额度。')
  return amount
}

/**
 * 把「这个工具还能再用多少」翻成一次更新调用的入参。两个后端拿到的都是
 * 剩余额度:NewAPI 的 remain_quota 本身就是剩余,另一个后端的适配层会把
 * 已用量加回去再写总额,所以这里不需要区分。
 */
export function buildManagedCliKeyLimitUpdate(
  limit: ManagedCliKeyLimit,
  amount: number | null,
  quotaPerUnit: number,
  siteId: AccountKeyQuotaSite,
): AccountKeyUpdateInput {
  const key = limit.key
  if (!key) throw new Error('该工具尚无对应的密钥，请先在首页配置该工具，密钥将自动签发。')
  const unlimited = amount === null
  return {
    id: key.id,
    name: key.name,
    group: limit.group,
    remainQuota: accountKeyQuota(unlimited ? 0 : amount, quotaPerUnit, siteId, unlimited),
    unlimitedQuota: unlimited,
    expiredTime: accountKeyExpiredTime(key.expiredAt),
  }
}

const managedKeyPageSize = 100
// 五页是安全阀而不是预期值:托管 Key 只有四把,真到第五页仍没认全,说明
// 这个账号的密钥多到该自己去密钥列表里找,不值得再翻下去。
const managedKeyPageLimit = 5

/** 托管 Key 可能落在任意一页,按页拉到翻完或到上限为止,只留下认得出的那几把。 */
export async function loadManagedCliKeys(
  load: (page: number, pageSize: number) => Promise<{ total: number; keys: AccountKey[] }>,
  siteId: AccountKeyQuotaSite,
  /** 同 resolveManagedCliKeyLimits 的 username。 */
  username?: string,
): Promise<AccountKey[]> {
  const names = new Set(providerIds.flatMap((provider) => managedKeyNames(siteId, provider, username)))
  const found: AccountKey[] = []
  for (let page = 1; page <= managedKeyPageLimit; page++) {
    const batch = await load(page, managedKeyPageSize)
    for (const key of batch.keys) {
      if (names.has(key.name) || key.managedProvider) found.push(key)
    }
    if (!batch.keys.length || page * managedKeyPageSize >= batch.total) break
  }
  return found
}
