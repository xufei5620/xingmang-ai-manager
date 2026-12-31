import { useEffect, useState } from 'react'
import type { AutomationDomainService, AutomationOverview } from '../../../core/automation-contract'
import { AutomationsPage as AutomationsView } from '../../pages/automations/AutomationsPage'
import type { AutomationLoadError, AutomationNeed, UnfinishedTask } from '../../pages/automations/types'
import type { UiDomainApi } from '../bridge'
import { unsavedWorkOf } from '../unsaved-work'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly automations: UiDomainApi<AutomationDomainService> }
}

type AutomationsApi = UiDomainApi<AutomationDomainService>

/** 联网、出图、日历、店铺、收款还没有一样确认在自动任务里做得成，靠它们的推荐任务先不显示。 */
const confirmedNeeds: ReadonlySet<AutomationNeed> = new Set()
const clockMs = 30_000
const slowReadMs = 5_000

// 认人，不认哪一次登录：换一页、续上登录都还在，换了人就是另一份，不会看到上一个人写的。
const drafts = new WeakMap<object, UnfinishedTask>()
const toldRestored = new WeakSet<object>()

/** 先听着再去读，读的时候变过的以听到的为准，旧的不会盖住新的。 */
export function watchAutomations(
  api: Pick<AutomationsApi, 'getOverview' | 'subscribe'>,
  onOverview: (overview: AutomationOverview) => void,
  onError: (error: AutomationLoadError) => void,
  retrySlowRead = false,
): () => void {
  let current = true
  let waiting = true
  let timer: ReturnType<typeof setTimeout> | undefined
  function finishRead() {
    waiting = false
    clearTimeout(timer)
  }
  const unsubscribe = api.subscribe((event) => {
    if (!current) return
    finishRead()
    onOverview(event.overview)
  })
  // 登录后第一次读可能还在等工具检测。只在页面上重读一次，侧栏计数不跟着重试。
  async function read(isRetry: boolean) {
    let retryStarted = false
    if (retrySlowRead) {
      timer = setTimeout(() => {
        if (isRetry) {
          // 还可以等到这次的回话或主动推送。点了「重新读取」则由清理函数作废。
          onError({ text: '读取自动任务用时较长，请重试', damaged: false })
        } else {
          retryStarted = true
          void read(true)
        }
      }, slowReadMs)
    }
    try {
      const result = await api.getOverview()
      // 同一账号的两次只读，先拿到的有效结果就能显示。重读开始后，旧错误不能截断它。
      if (!waiting || (retryStarted && !result.ok)) return
      finishRead()
      if (result.ok) onOverview(result.data)
      else {
        const { code, customerMessage } = result.error
        onError({ text: customerMessage, damaged: code === 'STORAGE_DAMAGED', ...(code === 'STORAGE_NEWER' ? { newer: true } : {}) })
      }
    } catch {
      if (!waiting || retryStarted) return
      finishRead()
      onError({ text: '自动任务读取失败', damaged: false })
    }
  }
  if (waiting) void read(false)
  return () => {
    current = false
    finishRead()
    unsubscribe()
  }
}

export function expiredPlanAt(overview: AutomationOverview | null, now: Date): string | null {
  return overview?.tasks.find((task) => task.enabled && !task.pause && task.nextRunAt && Date.parse(task.nextRunAt) <= now.getTime())?.nextRunAt ?? null
}

function AutomationsHostPage({ domains, accountScope, platform, openFeatures, showToast, navigate, openConversation }: HostPageProps<'automations'>) {
  const api = domains.automations
  const [overview, setOverview] = useState<AutomationOverview | null>(null)
  const [loadError, setLoadError] = useState<AutomationLoadError>()
  const [attempt, setAttempt] = useState(0)
  const [now, setNow] = useState(() => new Date())
  const [unfinished, setUnfinished] = useState(() => drafts.get(accountScope) ?? null)
  const work = unsavedWorkOf(accountScope)

  useEffect(() => watchAutomations(api, (next) => {
    setOverview(next)
    setLoadError(undefined)
    setNow(new Date())
    if (next.restored && !toldRestored.has(accountScope)) {
      toldRestored.add(accountScope)
      showToast({ text: '任务文件损坏，已恢复上一次保存的内容，请核对' })
    }
  }, setLoadError, true), [api, accountScope, attempt, showToast])

  // 这一页正在被换掉时也会来，那时改状态没用了，所以先存好。
  function keepDraft(draft: UnfinishedTask | null): void {
    if (draft) drafts.set(accountScope, draft)
    else drafts.delete(accountScope)
    work.setAutomationDraft(draft !== null)
    setUnfinished(draft)
  }

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), clockMs)
    return () => window.clearInterval(timer)
  }, [])

  // 任务错峰启动，计划时间到了不一定马上有推送。只在过点时重读，同一过期时间不反复请求。
  const expired = expiredPlanAt(overview, now)
  useEffect(() => {
    if (expired) setAttempt((count) => count + 1)
  }, [expired])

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
      onDraftStatus={work.setAutomationDraft}
      onReload={() => {
        setLoadError(undefined)
        setAttempt((count) => count + 1)
      }}
      onOpenConversation={(id) => (openConversation ? openConversation(id) : navigate('history'))}
      onOpenUpdates={openFeatures.has('updates') ? () => navigate('updates') : undefined}
      onOpenAgents={openFeatures.has('agents') ? () => navigate('agents') : undefined}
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
