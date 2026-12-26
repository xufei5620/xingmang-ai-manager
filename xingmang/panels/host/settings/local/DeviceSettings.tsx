import type { ReactNode } from 'react'
import type { UiSettings, UiSettingsSnapshot, UiUpdateSettingsInput } from '../../../../core/settings-contract'
import type { SettingsSectionId } from '../../../app/settings'
import { AppearancePage } from '../../../pages/settings/AppearancePage'
import { GeneralPage } from '../../../pages/settings/GeneralPage'
import { KeyboardPage } from '../../../pages/settings/KeyboardPage'
import { NetworkPage } from '../../../pages/settings/NetworkPage'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { SettingsState } from './SettingsState'
import { useSettings } from './use-settings'

type DevicePageProps = HostSettingsProps<'settings'>

/** 「恢复默认」改回去的几项。跟主进程没设过时的默认一样。 */
export const defaultAppearance: UiUpdateSettingsInput = {
  theme: 'system',
  scale: '100',
  largeText: false,
  reduceMotion: false,
  highContrast: false,
  hardwareAcceleration: true,
}

/** 选了还没有效果的，样式做好以前不显示。 */
export const unstyledPreferences = ['largeText', 'highContrast'] as const

/** 这台电脑上改不了的不带上，免得一项不行整次都算没存成。 */
export function pickResettable(unavailable: UiSettingsSnapshot['unavailable']): UiUpdateSettingsInput {
  return Object.fromEntries(Object.entries(defaultAppearance).filter(([key]) => !unavailable.some((name) => name === key)))
}

function LoadedSettings({ props, section, children }: { props: DevicePageProps; section: SettingsSectionId; children(settings: UiSettings, snapshot: UiSettingsSnapshot, change: (input: UiUpdateSettingsInput) => void): ReactNode }) {
  const { data, retry, change } = useSettings(props.domains.settings, props.showToast)
  if (data.status !== 'ready') return <SettingsState section={section} failure={data.status === 'failed' ? data.message : undefined} onRetry={retry} />
  return children(data.value.settings, data.value, change)
}

function GeneralSettings(props: DevicePageProps) {
  return (
    <LoadedSettings props={props} section="general">
      {(settings, { unavailable, launchAtLoginNote }, change) => (
        <GeneralPage platform={props.platform} preferences={settings} unavailable={unavailable} launchNote={launchAtLoginNote ?? undefined} onChange={change} />
      )}
    </LoadedSettings>
  )
}

function AppearanceSettings(props: DevicePageProps) {
  return (
    <LoadedSettings props={props} section="appearance">
      {(settings, { unavailable, pendingRestart }, change) => (
        <AppearancePage
          theme={settings.theme === 'system' ? 'auto' : settings.theme}
          preferences={settings}
          unavailable={[...unavailable, ...unstyledPreferences]}
          accelerationPending={pendingRestart.includes('hardwareAcceleration')}
          onThemeChange={(theme) => change({ theme: theme === 'auto' ? 'system' : theme })}
          onChange={change}
          onReset={() => change(pickResettable(unavailable))}
        />
      )}
    </LoadedSettings>
  )
}

function NetworkSettings(props: DevicePageProps) {
  return (
    <LoadedSettings props={props} section="network">
      {(settings, { pendingRestart }, change) => (
        <NetworkPage
          preferences={{ route: settings.route, remindRestart: settings.remindRestart, downloadSource: settings.downloadSource }}
          routePending={pendingRestart.includes('route')}
          onChange={change}
        />
      )}
    </LoadedSettings>
  )
}

function ShortcutSettings({ platform }: DevicePageProps) {
  return <KeyboardPage platform={platform} />
}

export const generalSettings = defineSettingsPage({ section: 'general', requires: ['settings'], Page: GeneralSettings })
export const appearanceSettings = defineSettingsPage({ section: 'appearance', requires: ['settings'], Page: AppearanceSettings })
export const networkSettings = defineSettingsPage({ section: 'network', requires: ['settings'], Page: NetworkSettings })
export const shortcutSettings = defineSettingsPage({ section: 'shortcuts', requires: ['settings'], Page: ShortcutSettings })
