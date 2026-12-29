import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiAccessEntry, UiAccessGroups, UiAccessList, UiAccessModelScope, UiChangeQuotaInput } from '../../../../core/access-contract'
import type { UiResult } from '../../../../core/common'
import type { KeyModelScope, NewKeyRequest } from '../../../pages/settings/ApiKeyDialogs'
import { ApiKeysPage, type AccessKeySummary } from '../../../pages/settings/ApiKeysPage'
import type { SettingsActionResult } from '../../../pages/settings/use-settings-action'
import { useLatestRequest } from '../../latest-request'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded, type Loaded } from '../use-loaded'

const daysByLifetime = { forever: null, 30: 30, 90: 90, 365: 365 } as const

function describeRemaining(amount: number | null, unlimited: boolean): string {
  if (unlimited) return '不限额'
  if (amount === null || !Number.isFinite(amount)) return '剩余额度未读到'
  if (amount < 0) return amount > -0.01 ? '超出额度不到 $0.01' : `剩余 -$${Math.abs(amount).toFixed(2)}`
  // 很小的余额也要和已用完区分开；用过的几乎都带六位小数，跟「已使用」一样只写到分。
  return amount > 0 && amount < 0.01 ? '剩余不到 $0.01' : `剩余 $${amount.toFixed(2)}`
}

export function toAccessSummary({ entryId, name, tail, usedAmount, remainingAmount, unlimited, status, expiresAt, createdAt, usage }: UiAccessEntry): AccessKeySummary {
  const expiry = expiresAt === null ? null : new Date(expiresAt)
  // 手动停用后服务端仍可能只标「停用」。过期优先，补额度也不能延长有效期。
  const expired = status === 'expired' || (expiry !== null && expiry.getTime() <= Date.now())
  const exhausted = status === 'exhausted' || (!unlimited && remainingAmount !== null && remainingAmount <= 0)
  return {
    id: entryId,
    name,
    tail,
    createdAt,
    usage,
    usedAmount,
    usedLabel: usedAmount === null ? undefined : `$${usedAmount.toFixed(2)}`,
    remainingLabel: describeRemaining(remainingAmount, unlimited),
    enabled: status === 'enabled' && !expired && !exhausted,
    stoppedReason: expired ? 'expired' : exhausted ? 'exhausted' : undefined,
    expiryLabel: expiry && !expired ? `${expiry.getFullYear()} 年 ${expiry.getMonth() + 1} 月 ${expiry.getDate()} 日到期` : undefined,
  }
}

function toActionResult(result: UiResult<unknown, string>): SettingsActionResult {
  return result.ok ? { ok: true } : { ok: false, message: result.error.customerMessage }
}

function AccessSettings({ domains, intent, showToast }: HostSettingsProps<'access'>) {
  const { access } = domains
  const load = useCallback(() => access.list(), [access])
  const { data, refresh, refreshFailure, refreshAfterWrite, retry } = useLoaded<UiAccessList, string>(load)
  const [scopes, setScopes] = useState<Loaded<readonly KeyModelScope[]>>({ status: 'loading' })
  /** 打开新建或点「重新读取」才读模型，0 是还没开过。 */
  const [opened, setOpened] = useState(0)
  const list = data.status === 'ready' ? data.value : null
  const sessionRevision = list?.sessionRevision
  const quotaRequest = useLatestRequest()
  const disableRequest = useLatestRequest()
  const disabling = useRef(false)
  const groupRequest = useLatestRequest()
  const [expandedGroups, setExpandedGroups] = useState<UiAccessGroups>()

  useEffect(() => {
    const unsubscribe = access.subscribe((event) => {
      if (sessionRevision !== undefined && event.sessionRevision !== sessionRevision) {
        quotaRequest.invalidate()
        disableRequest.invalidate()
        groupRequest.invalidate()
        setExpandedGroups(undefined)
        retry()
      } else if (!disabling.current) refresh()
    })
    return () => {
      quotaRequest.invalidate()
      disableRequest.invalidate()
      disabling.current = false
      unsubscribe()
    }
  }, [access, sessionRevision, quotaRequest, disableRequest, groupRequest, refresh, retry])

  useEffect(() => {
    if (opened === 0) return
    let current = true
    void settle<ReadonlyArray<UiAccessModelScope>, string>(() => access.listModelScopes()).then((result) => {
      if (!current) return
      if (result.ok) {
        setScopes({ status: 'ready', value: result.data.map(({ scopeId, label }) => ({ value: scopeId, label })) })
      } else {
        const message = result.error.code === 'UNAVAILABLE' && navigator.onLine === false
          ? '网络已断开，请连接网络后重试。'
          : result.error.customerMessage || '模型读取失败，请检查网络后重试。'
        setScopes({ status: 'failed', message })
      }
    })
    return () => { current = false }
  }, [access, opened])

  async function act(call: () => Promise<UiResult<unknown, string>>): Promise<SettingsActionResult> {
    return toActionResult(await settle(call))
  }

  async function disable(entryId: string): Promise<SettingsActionResult> {
    const switched = { ok: false, message: '登录状态已变化，请重新选择密钥' } as const
    if (sessionRevision === undefined) return switched
    // 主进程可能先发变更通知，再返回停用结果。等这次写完一起读，避免抢先读到旧列表。
    const current = disableRequest.begin()
    disabling.current = true
    const result = await settle(() => access.disable({ entryId, sessionRevision }))
    if (!current()) return switched
    disabling.current = false
    if (result.ok) {
      refreshAfterWrite((shown) => shown.sessionRevision !== sessionRevision ? shown : {
        ...shown,
        entries: shown.entries.map((entry) => entry.entryId === entryId && entry.status === 'enabled'
          ? { ...entry, status: 'disabled' } : entry),
      })
    } else refresh()
    return toActionResult(result)
  }

  async function saveGroups(next: UiAccessGroups) {
    setExpandedGroups(next)
    const current = groupRequest.begin()
    const result = await settle(() => access.saveGroups(next))
    if (current() && !result.ok) showToast({ text: result.error.customerMessage })
  }

  async function copy(call: () => Promise<UiResult<unknown, string>>, done: string): Promise<SettingsActionResult> {
    const result = await act(call)
    if (result.ok) showToast({ text: done })
    return result
  }

  async function create({ name, models, lifetime }: NewKeyRequest) {
    const result = await settle(() => access.create({ name, scopeId: models, validDays: daysByLifetime[lifetime] }))
    if (!result.ok) return { ok: false, message: result.error.customerMessage } as const
    return { ok: true, key: result.data.entry ? toAccessSummary(result.data.entry) : undefined } as const
  }

  async function test(entryId: string) {
    const result = await settle(() => access.test({ entryId }))
    if (!result.ok) return { ok: false, message: result.error.customerMessage } as const
    return { ok: true, summary: `连接正常，${result.data.durationMs} 毫秒` } as const
  }

  async function changeQuota(input: UiChangeQuotaInput): Promise<SettingsActionResult> {
    const switched = { ok: false, message: '登录状态已变化，请重新打开额度设置' } as const
    if (input.sessionRevision !== sessionRevision) return switched
    const current = quotaRequest.begin()
    const result = await settle(() => access.changeQuota(input))
    if (!current()) return switched
    if (!result.ok) {
      if (result.error.code === 'UNCONFIRMED' || result.error.code === 'UNEXPECTED') {
        refresh()
        return { ok: false, message: '未能确认额度是否已改，请先核对剩余额度再操作。' }
      }
      return { ok: false, message: result.error.customerMessage }
    }
    const messages = { saved: '额度已改', enabled: '额度已改，已启用', 'needs-enable': '额度已改，还没启用' }
    showToast({ text: messages[result.data.outcome] })
    return { ok: true }
  }

  return (
    <ApiKeysPage
      keys={list ? list.entries.map(toAccessSummary) : null}
      expandedGroups={expandedGroups ?? list?.expandedGroups}
      showStoppedInitially={intent?.kind === 'show-disabled-keys'}
      onExpandedGroupsChange={(next) => void saveGroups(next)}
      loadFailure={data.status === 'failed' ? data.message : undefined}
      refreshFailure={list ? refreshFailure : undefined}
      note={list?.incomplete ? `仅显示前 ${list.entries.length} 个` : undefined}
      modelScopes={scopes.status === 'ready' ? scopes.value : null}
      scopeFailure={scopes.status === 'failed' ? scopes.message : undefined}
      onOpenNew={() => {
        setScopes({ status: 'loading' })
        setOpened((count) => count + 1)
      }}
      onReload={list ? refresh : retry}
      onCreate={create}
      quota={list ? { sessionRevision: list.sessionRevision, rules: list.quotaRules, save: changeQuota } : undefined}
      onEnable={list?.canEnable ? (entryId) => act(() => access.enable({ entryId })) : undefined}
      onDisable={list?.canDisable ? disable : undefined}
      onDelete={(entryId) => act(() => access.remove({ entryId }))}
      onCopySecret={(entryId) => copy(() => access.copyContent({ entryId }), '已复制，1 分钟后从剪贴板清除')}
      onCopyAddress={(kind) => copy(() => access.copyAddress({ kind }), '已复制')}
      onTest={test}
    />
  )
}

export const accessSettings = defineSettingsPage({ section: 'api-keys', requires: ['access'], Page: AccessSettings })
