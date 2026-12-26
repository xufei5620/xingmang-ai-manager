import { useState } from 'react'
import type { SettingsActionResult } from '../pages/settings/use-settings-action'

export function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds))
}

export async function succeed(): Promise<SettingsActionResult> {
  await wait(120)
  return { ok: true }
}

const kept = new Map<string, unknown>()

/** 换到别的页再回来还在，重新打开预览才清掉。真的软件里由接数据那一层管。 */
export function useKept<Value>(key: string, initial: Value): [Value, (next: Value) => void] {
  const [value, setValue] = useState(() => kept.has(key) ? kept.get(key) as Value : initial)
  return [value, (next) => {
    kept.set(key, next)
    setValue(next)
  }]
}
