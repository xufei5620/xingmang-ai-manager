import { useContext, useEffect } from 'react'
import type { UiSettings, UiSettingsSnapshot } from '../../../../core/settings-contract'
import { useOfferProblemNotice } from '../../../app/ProblemReportingNotice'
import { settingsSearch } from '../../../app/settings-search-context'
import type { UiDomainApis } from '../../bridge'
import { settle } from '../use-loaded'
import type {} from './domains'

const attributes = {
  'data-reduced-motion': 'reduceMotion',
  'data-large-text': 'largeText',
  'data-high-contrast': 'highContrast',
} as const satisfies Readonly<Record<string, keyof UiSettings>>

/** 外观里管整个窗口的几项写在最外层，样式按它变。界面大小由主进程直接缩放窗口。 */
export function applyDisplayPreferences(root: Pick<HTMLElement, 'setAttribute' | 'removeAttribute'>, settings: UiSettings): void {
  for (const [attribute, key] of Object.entries(attributes)) {
    if (settings[key]) root.setAttribute(attribute, 'true')
    else root.removeAttribute(attribute)
  }
}

export function useDisplayPreferences(service: UiDomainApis['settings'] | null): void {
  const offer = useOfferProblemNotice()
  const { setHiddenPreferences } = useContext(settingsSearch)
  useEffect(() => {
    if (!service) return undefined
    let current = true
    let updated = false
    // 外观和首次说明都跟着这台电脑走。复用这一份快照，任何一项未知或关着时都不说会发送。
    const notice = { markShown() { void settle(() => service.updateSettings({ problemReportingNoticeShown: true })) } }
    function apply(snapshot: UiSettingsSnapshot) {
      if (!current) return
      applyDisplayPreferences(document.documentElement, snapshot.settings)
      const hidden = [...snapshot.unavailable]
      if (!snapshot.settings.desktopNotifications) hidden.push('notifyTaskAttention', 'notifyTaskInterrupted', 'notifyLowBalance', 'notifyInstallResults', 'notifyAnnouncements')
      setHiddenPreferences(hidden)
      const enabled = snapshot.settings.sendErrorReports && snapshot.settings.shareUsageStatistics
        && !snapshot.unavailable.includes('shareUsageStatistics') && !snapshot.unavailable.includes('sendErrorReports')
      offer(enabled && snapshot.problemReportingNoticeShown === false ? notice : null)
    }
    const unsubscribe = service.subscribe(({ snapshot }) => {
      updated = true
      apply(snapshot)
    })
    void settle(() => service.getSettings()).then((result) => {
      if (!updated && result.ok) apply(result.data)
    })
    return () => {
      current = false
      unsubscribe()
      offer(null)
    }
  }, [service, offer, setHiddenPreferences])
}
