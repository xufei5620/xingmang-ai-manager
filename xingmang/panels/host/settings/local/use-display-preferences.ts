import { useContext, useEffect } from 'react'
import type { UiSettings, UiSettingsSnapshot } from '../../../../core/settings-contract'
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
  const { setHiddenPreferences } = useContext(settingsSearch)
  useEffect(() => {
    if (!service) return undefined
    function apply(snapshot: UiSettingsSnapshot) {
      applyDisplayPreferences(document.documentElement, snapshot.settings)
      const hidden = [...snapshot.unavailable]
      if (!snapshot.settings.desktopNotifications) hidden.push('notifyTaskAttention', 'notifyTaskInterrupted', 'notifyLowBalance', 'notifyInstallResults', 'notifyAnnouncements')
      setHiddenPreferences(hidden)
    }
    let current = true
    let updated = false
    const unsubscribe = service.subscribe(({ snapshot }) => {
      updated = true
      apply(snapshot)
    })
    void settle(() => service.getSettings()).then((result) => {
      if (current && !updated && result.ok) apply(result.data)
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [service, setHiddenPreferences])
}
