import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiResult } from '../../../../core/common'
import type { UiSettings, UiSettingsSnapshot, UiUpdateSettingsInput } from '../../../../core/settings-contract'
import { readResult } from '../../../pages/shared/read-result'
import type { ToastMessage } from '../../../ui/Toast'
import type { UiDomainApis } from '../../bridge'
import { settle, type Loaded } from '../use-loaded'
import type {} from './domains'

export interface SettingsAccess {
  readonly data: Loaded<UiSettingsSnapshot>
  retry(): void
  /** 先按改过的显示，没存成再变回真正存着的，并说一句。 */
  change(input: UiUpdateSettingsInput): void
  /** 这一次调用回来的那份更新，直接换上。 */
  adopt(snapshot: UiSettingsSnapshot): void
}

interface PendingChange {
  readonly id: number
  readonly input: UiUpdateSettingsInput
}

/** 几次改动还没存完时，后改的盖住先改的。 */
export function applyPendingChanges(settings: UiSettings, pending: ReadonlyArray<PendingChange>): UiSettings {
  return pending.reduce<UiSettings>((current, { input }) => ({ ...current, ...input }), settings)
}

export function useSettings(service: UiDomainApis['settings'] | null, showToast: (message: ToastMessage) => void): SettingsAccess {
  const [stored, setStored] = useState<Loaded<UiSettingsSnapshot>>({ status: 'loading' })
  const [pending, setPending] = useState<ReadonlyArray<PendingChange>>([])
  const [attempt, setAttempt] = useState(0)
  const generation = useRef(0)
  const lastChange = useRef(0)

  useEffect(() => {
    const mine = generation.current += 1
    if (!service) return undefined
    let updated = false
    const unsubscribe = service.subscribe(({ snapshot }) => {
      updated = true
      setStored({ status: 'ready', value: snapshot })
    })
    void readResult<UiSettingsSnapshot>(() => service.getSettings()).then((result) => {
      if (mine !== generation.current || updated) return
      setStored(result.ok ? { status: 'ready', value: result.data } : { status: 'failed', message: result.error.customerMessage })
    })
    return () => {
      generation.current += 1
      unsubscribe()
    }
  }, [service, attempt])

  const retry = useCallback(() => {
    setStored({ status: 'loading' })
    setAttempt((current) => current + 1)
  }, [])
  const adopt = useCallback((snapshot: UiSettingsSnapshot) => setStored({ status: 'ready', value: snapshot }), [])
  const change = useCallback((input: UiUpdateSettingsInput) => {
    if (!service) return
    const mine = generation.current
    const id = lastChange.current += 1
    setPending((current) => [...current, { id, input }])
    void settle<UiSettingsSnapshot, string>(() => service.updateSettings(input)).then(async (result) => {
      // 有一项没存成时，别的几项可能已经存下了，重新读一遍才知道现在是什么样。
      const fresh: UiResult<UiSettingsSnapshot, string> = result.ok ? result : await readResult<UiSettingsSnapshot>(() => service.getSettings())
      setPending((current) => current.filter((entry) => entry.id !== id))
      if (mine !== generation.current) return
      if (fresh.ok) setStored({ status: 'ready', value: fresh.data })
      if (!result.ok) showToast({ text: result.error.customerMessage })
    })
  }, [service, showToast])

  const data: Loaded<UiSettingsSnapshot> = stored.status === 'ready' && pending.length > 0
    ? { status: 'ready', value: { ...stored.value, settings: applyPendingChanges(stored.value.settings, pending) } }
    : stored
  return { data, retry, change, adopt }
}
