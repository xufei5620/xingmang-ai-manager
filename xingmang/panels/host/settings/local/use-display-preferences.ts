import { useEffect } from 'react'
import type { UiSettings } from '../../../../core/settings-contract'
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
  useEffect(() => {
    if (!service) return undefined
    let current = true
    let updated = false
    const unsubscribe = service.subscribe(({ snapshot }) => {
      updated = true
      applyDisplayPreferences(document.documentElement, snapshot.settings)
    })
    void settle(() => service.getSettings()).then((result) => {
      if (current && !updated && result.ok) applyDisplayPreferences(document.documentElement, result.data.settings)
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [service])
}
