import { useEffect, useState } from 'react'
import type { AutomationDomainService, AutomationOverview, AutomationTaskDraft } from '../../../core/automation-contract'
import { AutomationsPage as AutomationsView } from '../../pages/automations/AutomationsPage'
import type { AutomationLoadError, AutomationNeed } from '../../pages/automations/types'
import type { UiDomainApi } from '../bridge'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly automations: UiDomainApi<AutomationDomainService> }
}

type AutomationsApi = UiDomainApi<AutomationDomainService>

/** 联网、出图、日历、店铺、收款还没有一样确认在自动任务里做得成，靠它们的推荐任务先不显示。 */
const confirmedNeeds: ReadonlySet<AutomationNeed> = new Set()
const clockMs = 30_000

// 认人，不认哪一次登录：换一页、续上登录都还在，换了人就是另一份，不会看到上一个人写的。
const drafts = new WeakMap<object, AutomationTaskDraft>()
const toldRestored = new WeakSet<object>()

/** 先听着再去读，读的时候变过的以听到的为准，旧的不会盖住新的。 */
export function watchAutomations(
  api: Pick<AutomationsApi, 'getOverview' | 'subscribe'>,
  onOverview: (overview: AutomationOverview) => void,
  onError: (error: AutomationLoadError) => void,
): () => void {
  let current = true
  let heard = false
  const unsubscribe = api.subscribe((event) => {
    if (!current) return
    heard = true
    onOverview(event.overview)
  })
  void api.getOverview()
    .then((result) => {
      if (!current || heard) return
      if (result.ok) onOverview(result.data)
      else {
        const { code, customerMessage } = result.error
        onError({ text: customerMessage, damaged: code === 'STORAGE_DAMAGED', ...(code === 'STORAGE_NEWER' ? { newer: true } : {}) })
      }
    })
    .catch(() => { if (current && !heard) onError({ text: '自动任务读取失败', damaged: false }) })
  return () => {
    current = false
    unsubscribe()
  }
}

function AutomationsHostPage({ domains, accountScope, platform, openFeatures, showToast, navigate, openConversation }: HostPageProps<'automations'>) {
  const api = domains.automations
  const [overview, setOverview] = useState<AutomationOverview | null>(null)
  const [loadError, setLoadError] = useState<AutomationLoadError>()
  const [attempt, setAttempt] = useState(0)
  const [now, setNow] = useState(() => new Date())
  const [unfinished, setUnfinished] = useState(() => drafts.get(accountScope) ?? null)

  useEffect(() => watchAutomations(api, (next) => {
    setOverview(next)
    setLoadError(undefined)
    setNow(new Date())
    if (next.restored && !toldRestored.has(accountScope)) {
      toldRestored.add(accountScope)
      showToast({ text: '任务文件损坏，已恢复上一次保存的内容，请核对' })
    }
  }, setLoadError), [api, accountScope, attempt, showToast])

  // 这一页正在被换掉时也会来，那时改状态没用了，所以先存好。
  function keepDraft(draft: AutomationTaskDraft | null): void {
    if (draft) drafts.set(accountScope, draft)
    else drafts.delete(accountScope)
    setUnfinished(draft)
  }

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), clockMs)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <AutomationsView
      overview={overview}
      loadError={loadError}
      now={now}
      available={confirmedNeeds}
      actions={api}
      unfinished={unfinished}
      folders
      platform={platform}
      onUnfinishedChange={keepDraft}
      onReload={() => {
        setLoadError(undefined)
        setAttempt((count) => count + 1)
      }}
      onOpenConversation={(id) => (openConversation ? openConversation(id) : navigate('history'))}
      onOpenUpdates={openFeatures.has('updates') ? () => navigate('updates') : undefined}
      onNotify={showToast}
    />
  )
}

export const automationsPage = defineHostPage({
  id: 'automations',
  requires: ['automations'],
  entry: { label: '自动任务', icon: 'calendar-clock' },
  Page: AutomationsHostPage,
})
