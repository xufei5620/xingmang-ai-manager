import { useCallback, useEffect, useState } from 'react'
import type { UiActionHint } from '../../../core/index'
import type { AccountDomainService, AccountSavedEntry } from '../../../core/account-contract'
import { useAccountLeave } from '../../app/account-leave'
import { AccountSwitcher } from '../../pages/account/AccountSwitcher'
import { useSupportWarning } from '../../pages/account/SupportDraftWarning'
import type { SavedAccount } from '../../pages/account/types'
import { useSettingsAction } from '../../pages/settings/use-settings-action'
import type { UiDomainApis } from '../bridge'
import { useLatestRequest } from '../latest-request'
import { buildAvatarUrl } from '../settings/local/avatar-image'
import { readAccountTasks, taskReadFailure, type AccountTasks, type LocalAccountWork } from '../settings/running-tasks'
import { settle, useLoaded } from '../settings/use-loaded'
import { saveBeforeLeaving, type UnsavedWork } from '../unsaved-work'
import { restartAppLabel } from './login-actions'

/** 要去登录页的两种情况：加一个新账号，或者存着的那一个登录已经过期。 */
export type SignInRequest = { readonly kind: 'add' } | { readonly kind: 'expired'; readonly username: string }

interface HostAccountSwitcherProps {
  readonly account: AccountDomainService
  /** 头像领域没接通时给 null，显示名字首字。 */
  readonly avatars: UiDomainApis['avatars'] | null
  /** 正在答的对话有几段。 */
  readonly runningTaskCount: number
  readLocalWork?(): LocalAccountWork
  /** 还没存上的画布。只有眼前这个账号能存，换之前先存一次。 */
  readonly unsaved: Pick<UnsavedWork, 'count' | 'save'>
  onBack(): void
  /** 点了换到另一个账号是 true，有了结果是 false。 */
  onSwitching(switching: boolean): void
  onSwitched(name: string): void
  onSignIn(request: SignInRequest): void
  onRestartApp(): void
}

export function toSavedAccount(entry: AccountSavedEntry, avatarUrl: string | undefined): SavedAccount {
  return {
    id: entry.savedAccountId,
    name: entry.displayName?.trim() || entry.username,
    email: entry.username,
    avatarUrl,
    current: entry.isCurrent,
    expired: entry.sessionExpired,
  }
}

function useSavedAvatars(avatars: HostAccountSwitcherProps['avatars'], entries: readonly AccountSavedEntry[]): ReadonlyMap<string, string> {
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(new Map())
  const ids = entries.map(({ savedAccountId }) => savedAccountId).join('\n')
  useEffect(() => {
    if (!avatars || !ids) return undefined
    let current = true
    void settle(() => avatars.listSavedAvatars({ savedAccountIds: ids.split('\n') })).then(async (result) => {
      if (!result.ok) return
      const pictures = await Promise.all(result.data.map(async ({ savedAccountId, avatar }) => [savedAccountId, await buildAvatarUrl(avatar)] as const))
      if (current) setUrls(new Map(pictures.flatMap(([id, url]) => url ? [[id, url] as const] : [])))
    })
    return () => {
      current = false
    }
  }, [avatars, ids])
  return urls
}

export function HostAccountSwitcher({ account, avatars, runningTaskCount, readLocalWork, unsaved, onBack, onSwitching, onSwitched, onSignIn, onRestartApp }: HostAccountSwitcherProps) {
  const load = useCallback(() => account.listSavedAccounts(), [account])
  const { data, refresh, retry } = useLoaded(load)
  const entries = data.status === 'ready' ? data.value : []
  const urls = useSavedAvatars(avatars, entries)
  const [switchingId, setSwitchingId] = useState<string>()
  const [failure, setFailure] = useState<{ readonly message: string; readonly actionHint?: UiActionHint; readonly problemCode?: string }>()
  const shownFailure = failure ?? (data.status === 'failed' ? data : undefined)
  /** 等客户点头以后再做的那一步。 */
  const [waiting, setWaiting] = useState<AccountTasks & { readonly unsavedBoardCount: number; readonly proceed: () => void }>()
  const checking = useLatestRequest()
  const [checkingFor, setCheckingFor] = useState<string | null>()
  const { run } = useSettingsAction()
  const { pending } = useSupportWarning()
  const { guard, question, savingFor } = useAccountLeave('before-open')
  // 这一次只为草稿询问，等候时已经存好就撤掉询问，不替客户点继续。
  if (waiting && !pending && !waiting.runningTaskCount && !waiting.unsavedBoardCount && !waiting.draftWarning) setWaiting(undefined)

  // 去登录页登别的账号，登成了一样会停掉正在答的，所以走之前也问。
  async function askFirst(id: string | null, proceed: () => void): Promise<void> {
    const current = checking.begin()
    setCheckingFor(id)
    const unsavedBoardCount = await saveBeforeLeaving(unsaved)
    if (!current()) return
    const tasks = await readAccountTasks(account, '切换账号', runningTaskCount, readLocalWork)
    if (!current()) return
    setCheckingFor(undefined)
    if (!tasks) return setFailure({ message: taskReadFailure })
    if (tasks.runningTaskCount > 0 || tasks.draftWarning || unsavedBoardCount > 0 || pending) setWaiting({ ...tasks, unsavedBoardCount, proceed })
    else proceed()
  }

  useEffect(() => account.subscribe((event) => { if (event.type === 'saved-accounts-changed') refresh() }), [account, refresh])

  async function switchTo(entry: AccountSavedEntry) {
    if (entry.sessionExpired) return onSignIn({ kind: 'expired', username: entry.username })
    setFailure(undefined)
    setSwitchingId(entry.savedAccountId)
    let expired = false
    let actionHint: UiActionHint | undefined
    let problemCode: string | undefined
    onSwitching(true)
    const result = await run(async () => {
      const outcome = await settle(() => account.switchSavedAccount({ savedAccountId: entry.savedAccountId }))
      if (outcome.ok) {
        // 登录通知常比结果先到，这一框已经跟着换人关掉了，run 不再回结果，所以成了在这里就说。
        onSwitched(entry.displayName?.trim() || entry.username)
        return { ok: true }
      }
      expired = outcome.error.code === 'SAVED_ACCOUNT_EXPIRED'
      actionHint = outcome.error.actionHint
      if ('problemCode' in outcome.error && typeof outcome.error.problemCode === 'string') problemCode = outcome.error.problemCode
      return { ok: false, message: outcome.error.customerMessage }
    }).finally(() => onSwitching(false))
    if (!result) return
    setSwitchingId(undefined)
    if (result.ok) return
    if (expired) onSignIn({ kind: 'expired', username: entry.username })
    else setFailure({ message: result.message, actionHint, problemCode })
  }

  async function remove(savedAccountId: string) {
    setFailure(undefined)
    let actionHint: UiActionHint | undefined
    const result = await run(async () => {
      const outcome = await settle(() => account.removeSavedAccount({ savedAccountId }))
      if (outcome.ok) return { ok: true }
      actionHint = outcome.error.actionHint
      return { ok: false, message: outcome.error.customerMessage }
    })
    if (!result) return
    if (result.ok) refresh()
    else setFailure({ message: result.message, actionHint })
  }

  if (question) return question
  return (
    <AccountSwitcher
      accounts={entries.map((entry) => toSavedAccount(entry, urls.get(entry.savedAccountId)))}
      switchingId={switchingId}
      savingFor={checkingFor === undefined ? savingFor : checkingFor}
      failure={shownFailure?.message}
      problemCode={failure?.problemCode}
      failureAction={shownFailure?.actionHint === 'restart-app'
        ? { label: restartAppLabel, onSelect: onRestartApp }
        : !failure && data.status === 'failed' ? { label: '重试', onSelect: retry } : undefined}
      asking={waiting && {
        runningTaskCount: waiting.runningTaskCount,
        runningTaskWarning: waiting.runningTaskWarning,
        draftWarning: waiting.draftWarning,
        unsavedBoardCount: waiting.unsavedBoardCount,
        onConfirm: () => {
          setWaiting(undefined)
          waiting.proceed()
        },
        onCancel: () => setWaiting(undefined),
      }}
      onBack={onBack}
      onSwitch={(id) => {
        const entry = entries.find(({ savedAccountId }) => savedAccountId === id)
        if (entry) guard(() => void askFirst(id, () => void switchTo(entry)), id)
      }}
      onRemove={(id) => void remove(id)}
      onAdd={() => guard(() => void askFirst(null, () => onSignIn({ kind: 'add' })), null)}
    />
  )
}
