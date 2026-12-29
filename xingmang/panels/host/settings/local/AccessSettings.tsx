import { useCallback, useEffect, useState } from 'react'
import type { UiAccessEntry, UiAccessGroups, UiAccessList, UiAccessModelScope, UiChangeQuotaInput } from '../../../../core/access-contract'
import type { UiResult } from '../../../../core/common'
import type { KeyModelScope, NewKeyRequest } from '../../../pages/settings/ApiKeyDialogs'
import { ApiKeysPage, type AccessKeySummary } from '../../../pages/settings/ApiKeysPage'
import type { SettingsActionResult } from '../../../pages/settings/use-settings-action'
import { useLatestRequest } from '../../latest-request'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'

const stoppedLabels: Readonly<Record<Exclude<UiAccessEntry['status'], 'enabled'>, string>> = { disabled: '已停用', expired: '已到期', exhausted: '额度已用完' }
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
  return {
    id: entryId,
    name,
    tail,
    createdAt,
    usage,
    usedAmount,
    usedLabel: usedAmount === null ? undefined : `$${usedAmount.toFixed(2)}`,
    remainingLabel: describeRemaining(remainingAmount, unlimited),
    enabled: status === 'enabled',
    stoppedLabel: status === 'enabled' ? undefined : stoppedLabels[status],
    expiryLabel: expiry && status !== 'expired' ? `${expiry.getFullYear()} 年 ${expiry.getMonth() + 1} 月 ${expiry.getDate()} 日到期` : undefined,
  }
}

function toActionResult(result: UiResult<unknown, string>): SettingsActionResult {
  return result.ok ? { ok: true } : { ok: false, message: result.error.customerMessage }
}

function AccessSettings({ domains, showToast }: HostSettingsProps<'access'>) {
  const { access } = domains
  const load = useCallback(() => access.list(), [access])
  const { data, refresh, retry } = useLoaded<UiAccessList, string>(load)
  const [scopes, setScopes] = useState<ReadonlyArray<KeyModelScope> | null>(null)
  /** 每开一次新建就重新读一遍可选的模型，0 是还没开过。 */
  const [opened, setOpened] = useState(0)
  const list = data.status === 'ready' ? data.value : null
  const sessionRevision = list?.sessionRevision
  const quotaRequest = useLatestRequest()
  const groupRequest = useLatestRequest()
  const [expandedGroups, setExpandedGroups] = useState<UiAccessGroups>()

  useEffect(() => {
    const unsubscribe = access.subscribe((event) => {
      if (sessionRevision !== undefined && event.sessionRevision !== sessionRevision) {
        quotaRequest.invalidate()
        retry()
      } else refresh()
    })
    return () => {
      quotaRequest.invalidate()
      unsubscribe()
    }
  }, [access, sessionRevision, quotaRequest, refresh, retry])

  useEffect(() => {
    if (opened === 0) return
    let current = true
    void settle<ReadonlyArray<UiAccessModelScope>, string>(() => access.listModelScopes()).then((result) => {
      if (current) setScopes(result.ok ? result.data.map(({ scopeId, label }) => ({ value: scopeId, label })) : [])
    })
    return () => { current = false }
  }, [access, opened])

  async function act(call: () => Promise<UiResult<unknown, string>>): Promise<SettingsActionResult> {
    return toActionResult(await settle(call))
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
      onExpandedGroupsChange={(next) => void saveGroups(next)}
      loadFailure={data.status === 'failed' ? data.message : undefined}
      note={list?.incomplete ? `仅显示前 ${list.entries.length} 个` : undefined}
      modelScopes={scopes}
      onOpenNew={() => {
        setScopes(null)
        setOpened((count) => count + 1)
      }}
      onReload={retry}
      onCreate={create}
      quota={list ? { sessionRevision: list.sessionRevision, rules: list.quotaRules, save: changeQuota } : undefined}
      onEnable={list?.canEnable ? (entryId) => act(() => access.enable({ entryId })) : undefined}
      onDisable={list?.canDisable ? (entryId) => act(() => access.disable({ entryId, sessionRevision: list.sessionRevision })) : undefined}
      onDelete={(entryId) => act(() => access.remove({ entryId }))}
      onCopySecret={(entryId) => copy(() => access.copyContent({ entryId }), '已复制，1 分钟后从剪贴板清除')}
      onCopyAddress={(kind) => copy(() => access.copyAddress({ kind }), '已复制')}
      onTest={test}
    />
  )
}

export const accessSettings = defineSettingsPage({ section: 'api-keys', requires: ['access'], Page: AccessSettings })
