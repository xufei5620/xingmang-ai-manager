import { useCallback, useEffect, useState } from 'react'
import type { InvitesDomainService, InvitesSummary } from '../../../core/invites-contract'
import { imageNotCopied, imageNotSaved, InvitePage as InviteView } from '../../pages/invite/InvitePage'
import type { InviteSummary, TransferOutcome, TransferRequest } from '../../pages/invite/types'
import type { UiDomainApi } from '../bridge'
import { useLatestRequest } from '../latest-request'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly invites: UiDomainApi<InvitesDomainService> }
}

type InvitesApi = UiDomainApi<InvitesDomainService>
type LoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly message?: string }
  | { readonly status: 'ready'; readonly summary: InvitesSummary }

function joinedLabel(joinedAt: string | null, now: Date): string | undefined {
  const joined = joinedAt === null ? null : new Date(joinedAt)
  if (!joined || Number.isNaN(joined.getTime())) return undefined
  const day = `${joined.getMonth() + 1} 月 ${joined.getDate()} 日 注册`
  return joined.getFullYear() === now.getFullYear() ? day : `${joined.getFullYear()} 年 ${day}`
}

export function toInviteSummary(summary: InvitesSummary, now: Date): InviteSummary {
  return {
    code: summary.code,
    qr: summary.qr,
    rebatePercent: summary.rebatePercent,
    invitedCount: summary.invitedCount,
    availableReward: summary.availableReward,
    totalReward: summary.totalReward,
    records: summary.records?.map(({ id, account, joinedAt, earned }) => ({ id, account, joinedLabel: joinedLabel(joinedAt, now), earned })) ?? null,
    transferAllOnly: summary.transferAllOnly,
  }
}

/**
 * 只有明确没转成的才留在弹窗里给客户改；说不准的关掉弹窗、说清楚，不留着让人再点一次。
 * 请求本身抛错也是说不准，照样往外抛，由页面关掉弹窗。
 */
export async function requestTransfer(
  api: Pick<InvitesApi, 'transferReward'>,
  request: TransferRequest,
  notify: (text: string) => void,
): Promise<TransferOutcome> {
  const result = await api.transferReward(request)
  if (!result.ok && (result.error.code === 'TRANSFER_REJECTED' || result.error.code === 'INVALID_INPUT')) {
    return { status: 'rejected', message: result.error.customerMessage }
  }
  notify(result.ok ? '返利已转入余额' : result.error.customerMessage)
  return { status: 'done' }
}

export async function shareResult(send: () => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: { readonly customerMessage: string } }>, done: string | null, failed: string): Promise<string | null> {
  try {
    const result = await send()
    return result.ok ? done : result.error.customerMessage
  } catch {
    return failed
  }
}

function InviteHostPage({ domains, dark, showToast, navigate }: HostPageProps<'invites'>) {
  const api = domains.invites
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [justJoined, setJustJoined] = useState(false)
  const latest = useLatestRequest()

  // 已经有数字时后台再读，屏幕上留着原来的；读失败也不清空，只在第一次读不到时才画失败。
  const reload = useCallback(async () => {
    const current = latest.begin()
    function failed(message?: string) {
      if (current()) setState((shown) => shown.status === 'ready' ? shown : { status: 'failed', message })
    }
    try {
      const result = await api.getSummary()
      if (!result.ok) return failed(result.error.customerMessage)
      if (!current()) return
      setState({ status: 'ready', summary: result.data })
      if (result.data.joinedSinceLastVisit) setJustJoined(true)
    } catch {
      failed()
    }
  }, [api, latest])

  useEffect(() => {
    const unsubscribe = api.subscribe(reload)
    void reload()
    return () => {
      latest.invalidate()
      unsubscribe()
    }
  }, [api, latest, reload])

  async function share(send: Parameters<typeof shareResult>[0], done: string | null, failed: string) {
    const text = await shareResult(send, done, failed)
    if (text) showToast({ text })
  }

  async function readImage(image: Blob): Promise<{ readonly png: Uint8Array }> {
    return { png: new Uint8Array(await image.arrayBuffer()) }
  }

  const summary = state.status === 'ready' ? state.summary : null
  return (
    <InviteView
      back={{ label: '首页', onBack: () => navigate('home') }}
      dark={dark}
      name={summary?.accountName ?? ''}
      balance={summary?.balance ?? null}
      state={state.status === 'ready' ? { status: 'ready', summary: toInviteSummary(state.summary, new Date()) } : state}
      justJoined={justJoined}
      onCopyCode={() => { void share(() => api.copyCode(), '邀请码已复制', '没有复制成功，请再试一次') }}
      onCopyLink={() => { void share(() => api.copyLink(), '邀请链接已复制', '没有复制成功，请再试一次') }}
      onCopyImage={(image) => share(async () => api.copyImage(await readImage(image)), '图片已复制', imageNotCopied)}
      onSaveImage={async (image) => {
        let saved = false
        const text = await shareResult(async () => {
          const result = await api.saveImage(await readImage(image))
          saved = result.ok && result.data.saved
          return result
        }, null, imageNotSaved)
        if (text ?? saved) showToast({ text: text ?? '图片已保存' })
      }}
      onImageFailed={(text) => showToast({ text })}
      onTransfer={(request) => requestTransfer(api, request, (text) => showToast({ text }))}
      onTransferLost={() => {
        showToast({ text: '没收到结果，返利可能已经转入，请核对余额' })
        void reload()
      }}
      onReload={() => {
        setState({ status: 'loading' })
        void reload()
      }}
    />
  )
}

export const invitePage = defineHostPage({
  id: 'invite',
  requires: ['invites'],
  overHero: true,
  // 入口在账号菜单里，左侧栏不出。
  Page: InviteHostPage,
})
