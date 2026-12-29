import { useCallback, useEffect, useRef, useState } from 'react'

/** 点了按钮以后的结果。`field` 是要标红的那一格。 */
export type SettingsActionResult = { ok: true } | { ok: false; message: string; field?: string; partlyApplied?: boolean }

const unknownFailure: SettingsActionResult = { ok: false, message: '操作未完成，请稍后重试' }

/** 出错的原文可能带路径或内部说明，不给客户看。 */
export async function settleAction(action: () => Promise<SettingsActionResult>): Promise<SettingsActionResult> {
  try {
    return await action()
  } catch {
    return unknownFailure
  }
}

/**
 * 正在提交时不许再点一次；关掉以后才回来的结果不再理会。
 * `run` 在被挡住、或者已经关掉时回 undefined。
 */
export function useSettingsAction() {
  const [pending, setPending] = useState(false)
  const busy = useRef(false)
  const generation = useRef(0)
  useEffect(() => () => {
    generation.current += 1
    busy.current = false
  }, [])
  const run = useCallback(async (action: () => Promise<SettingsActionResult>): Promise<SettingsActionResult | undefined> => {
    if (busy.current) return undefined
    const mine = generation.current
    busy.current = true
    setPending(true)
    const result = await settleAction(action)
    if (mine !== generation.current) return undefined
    busy.current = false
    setPending(false)
    return result
  }, [])
  return { pending, run }
}
