import { useCallback, useEffect, useState } from 'react'
import type { UiAccessEntry, UiAccessList, UiAccessModelScope } from '../../../../core/access-contract'
import type { UiResult } from '../../../../core/common'
import type { KeyModelScope, NewKeyRequest } from '../../../pages/settings/ApiKeyDialogs'
import { ApiKeysPage, type AccessKeySummary } from '../../../pages/settings/ApiKeysPage'
import type { SettingsActionResult } from '../../../pages/settings/use-settings-action'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle, useLoaded } from '../use-loaded'

const stoppedLabels: Readonly<Record<Exclude<UiAccessEntry['status'], 'enabled'>, string>> = { disabled: '已停用', expired: '已到期', exhausted: '额度已用完' }
const daysByLifetime = { forever: null, 30: 30, 90: 90, 365: 365 } as const

export function toAccessSummary({ entryId, name, tail, usedAmount, status, expiresAt }: UiAccessEntry): AccessKeySummary {
  const expiry = expiresAt === null ? null : new Date(expiresAt)
  return {
    id: entryId,
    name,
    tail,
    usedLabel: usedAmount === null ? undefined : `$${usedAmount.toFixed(2)}`,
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

  useEffect(() => access.subscribe(() => refresh()), [access, refresh])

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

  return (
    <ApiKeysPage
      keys={list ? list.entries.map(toAccessSummary) : null}
      loadFailure={data.status === 'failed' ? data.message : undefined}
      note={list?.incomplete ? `仅显示前 ${list.entries.length} 个` : undefined}
      modelScopes={scopes}
      onOpenNew={() => {
        setScopes(null)
        setOpened((count) => count + 1)
      }}
      onReload={retry}
      onCreate={create}
      onEnable={list?.canEnable ? (entryId) => act(() => access.enable({ entryId })) : undefined}
      onDelete={(entryId) => act(() => access.remove({ entryId }))}
      onCopySecret={(entryId) => copy(() => access.copyContent({ entryId }), '已复制，1 分钟后从剪贴板清除')}
      onCopyAddress={(kind) => copy(() => access.copyAddress({ kind }), '已复制')}
      onTest={test}
    />
  )
}

export const accessSettings = defineSettingsPage({ section: 'api-keys', requires: ['access'], Page: AccessSettings })
