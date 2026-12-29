import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiResult } from '../../../../core/common'
import type { UiSettings, UiSettingsSnapshot, UiUpdateSettingsInput } from '../../../../core/settings-contract'
import { readResult } from '../../../pages/shared/read-result'
import type { ToastMessage } from '../../../ui/Toast'
import type { UiDomainApis } from '../../bridge'
import { createLatestRequest } from '../../latest-request'
import { createObservable, type Observable } from '../../observable'
import { settle, type Loaded } from '../use-loaded'
import type {} from './domains'

const privacyLabels = { sendErrorReports: '自动发送错误报告', shareUsageStatistics: '匿名使用统计' }
type PrivacyKey = keyof typeof privacyLabels
type PrivacyWrites = Observable<readonly PrivacyKey[]>

// 关掉设置页不代表写入结束。只按这次登录的接口记住还在写哪几项，不缓存客户的设置。
const privacyWrites = new WeakMap<UiDomainApis['settings'], PrivacyWrites>()

function writesFor(service: UiDomainApis['settings']): PrivacyWrites {
  let writes = privacyWrites.get(service)
  if (!writes) {
    writes = createObservable<readonly PrivacyKey[]>([])
    privacyWrites.set(service, writes)
  }
  return writes
}

export interface SettingsAccess {
  readonly data: Loaded<UiSettingsSnapshot>
  readonly savingPrivacy: readonly PrivacyKey[]
  retry(): void
  /** 一般设置先按改过的显示，隐私开关等确认写入后才变。 */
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
  const writes = service && writesFor(service)
  const [savingPrivacy, setSavingPrivacy] = useState<readonly PrivacyKey[]>(() => writes?.getState() ?? [])
  const [pending, setPending] = useState<ReadonlyArray<PendingChange>>([])
  const [attempt, setAttempt] = useState(0)
  const generation = useRef(0)
  const lastChange = useRef(0)

  useEffect(() => {
    const mine = generation.current += 1
    if (!service || !writes) return undefined
    const latest = createLatestRequest()
    const apply = (data: Loaded<UiSettingsSnapshot>) => {
      setStored(data)
      setSavingPrivacy(writes.getState())
    }
    const read = () => {
      const current = latest.begin()
      void readResult<UiSettingsSnapshot>(() => service.getSettings()).then((result) => {
        if (!current()) return
        apply(result.ok ? { status: 'ready', value: result.data } : { status: 'failed', message: result.error.customerMessage })
      })
    }
    const unsubscribe = service.subscribe(({ snapshot }) => {
      if (mine !== generation.current) return
      latest.invalidate()
      apply({ status: 'ready', value: snapshot })
    })
    let previous = writes.getState()
    const unsubscribeWrites = writes.subscribe(() => {
      const next = writes.getState()
      // 两项可能先后写、倒着回。完成时只认重读和更新的通知，不能用旧回执盖掉另一项。
      if (next.length < previous.length) read()
      else setSavingPrivacy(next)
      previous = next
    })
    read()
    return () => {
      generation.current += 1
      latest.invalidate()
      unsubscribeWrites()
      unsubscribe()
    }
  }, [service, writes, attempt])

  const retry = useCallback(() => {
    setStored({ status: 'loading' })
    setAttempt((current) => current + 1)
  }, [])
  const adopt = useCallback((snapshot: UiSettingsSnapshot) => setStored({ status: 'ready', value: snapshot }), [])
  const change = useCallback((input: UiUpdateSettingsInput) => {
    if (!service || !writes) return
    const privacy = input.sendErrorReports !== undefined ? 'sendErrorReports' : input.shareUsageStatistics !== undefined ? 'shareUsageStatistics' : null
    if (privacy) {
      if (writes.getState().includes(privacy)) return
      writes.setState((current) => [...current, privacy])
      void settle(() => service.updateSettings(input)).then((result) => {
        // 提示条由外壳持有，关页后也要告诉客户本次选择没有保存。
        if (!result.ok) {
          const { customerMessage } = result.error
          const label = privacyLabels[privacy]
          showToast({ text: customerMessage.includes(label) ? customerMessage : `“${label}”未能保存，请在「设置 › 数据隐私」中重试。` })
        }
        writes.setState((current) => current.filter((key) => key !== privacy))
      })
      return
    }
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
  }, [service, writes, showToast])

  const data: Loaded<UiSettingsSnapshot> = stored.status === 'ready' && pending.length > 0
    ? { status: 'ready', value: { ...stored.value, settings: applyPendingChanges(stored.value.settings, pending) } }
    : stored
  return { data, retry, change, adopt, savingPrivacy }
}
