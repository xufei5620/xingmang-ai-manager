import { useContext, useEffect, useRef } from 'react'
import type { UiInterfaceScale, UiSettings, UiSettingsSnapshot } from '../../../../core/settings-contract'
import { useOfferProblemNotice } from '../../../app/ProblemReportingNotice'
import { settingsSearch } from '../../../app/settings-search-context'
import { readResult } from '../../../pages/shared/read-result'
import type { UiDomainApis, UiScaleShortcut } from '../../bridge'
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

const scales: readonly UiInterfaceScale[] = ['90', '100', '110', '125']

export function useDisplayPreferences(service: UiDomainApis['settings'] | null, notify: (message: string) => void) {
  const requestScale = useRef<(shortcut: UiScaleShortcut) => void>(() => undefined)
  const offer = useOfferProblemNotice()
  const { setHiddenPreferences } = useContext(settingsSearch)
  useEffect(() => {
    requestScale.current = () => notify('界面大小暂时无法调整，请稍后再试')
    if (!service) return undefined
    let current = true
    let updated = false
    // 连按时等上一步落盘再读当前档位。中途在外观页改过，或上一步没存上，都以实际设置为准。
    let pending = Promise.resolve()
    requestScale.current = (shortcut) => {
      pending = pending.then(async () => {
        if (!current) return
        const read = await readResult<UiSettingsSnapshot>(() => service.getSettings())
        if (!current) return
        if (!read.ok) return notify(read.error.customerMessage)
        const from = read.data.settings.scale
        const scale = shortcut === 'reset' ? '100' : scales[scales.indexOf(from) + (shortcut === 'larger' ? 1 : -1)]
        if (!scale) return notify(`已经是${shortcut === 'larger' ? '最大' : '最小'}的 ${from}%`)
        if (scale === from) return
        const saved = await settle(() => service.updateSettings({ scale }))
        if (current && !saved.ok) notify(saved.error.customerMessage)
      })
    }
    // 外观和首次说明都跟着这台电脑走。复用这一份快照，任何一项未知或关着时都不说会发送。
    const notice = { markShown() { void settle(() => service.updateSettings({ problemReportingNoticeShown: true })) } }
    function apply(snapshot: UiSettingsSnapshot) {
      if (!current) return
      applyDisplayPreferences(document.documentElement, snapshot.settings)
      const hidden = [...snapshot.unavailable]
      if (!snapshot.settings.desktopNotifications) hidden.push('notifyTaskAttention', 'notifyTaskInterrupted', 'notifyLowBalance', 'notifyHighSpend', 'notifyInstallResults', 'notifyAnnouncements')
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
  }, [service, notify, offer, setHiddenPreferences])
  return requestScale
}
