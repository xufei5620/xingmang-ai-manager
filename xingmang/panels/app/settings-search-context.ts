import { createContext } from 'react'
import type { SettingMatch } from './settings-search'

interface SettingsSearch {
  readonly unavailable: ReadonlySet<string>
  readonly requested: SettingMatch | null
  request(match: SettingMatch | null): void
  setHiddenPreferences(keys: readonly string[]): void
  setUsageConversations(supported: boolean): void
}

export const settingsSearch = createContext<SettingsSearch>({
  unavailable: new Set(),
  requested: null,
  request: () => undefined,
  setHiddenPreferences: () => undefined,
  setUsageConversations: () => undefined,
})

/** 页签只在这次打开时读，之后仍由客户切换。 */
export const settingTarget = createContext<SettingMatch | null>(null)
