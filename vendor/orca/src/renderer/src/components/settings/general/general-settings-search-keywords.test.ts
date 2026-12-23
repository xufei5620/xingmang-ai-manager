import { afterAll, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import {
  getAccountsPaneSearchEntries,
  getAccountsZcodePlanSearchEntries
} from '../accounts/accounts-search'
import { getAdvancedNetworkSearchEntries } from '../advanced/network/advanced-network-search'
import { getAgentCacheTimerDurationSearchEntry } from '../agents/behavior/agent-cache-timer-search'
import { getAgentsPaneSearchEntries } from '../agents/agents-search'
import {
  getZcodeCliSetupSearchEntry,
  isZcodeCliSetupVisible
} from '../agents/launch/zcode-cli-setup-search'
import { getFloatingWorkspaceSearchEntries } from '../floating-workspaces/floating-workspace-search'
import { getInputPaneSearchEntries } from '../input/input-search'
import { isLocalNotificationsPaneVisible } from '../notifications/notifications-search'
import { buildSettingsNavigationMetadata } from '../navigation/useSettingsNavigationMetadata'
import { matchesSettingsSearch } from '../search/settings-search'
import {
  getAutomaticUpdatesSearchEntry,
  getCheckForUpdatesSearchEntry,
  getRemoteServerUpdatesSearchEntry,
  getUpdateDelaySearchEntry,
  isUpdateDelaySettingVisible
} from '../updates/updates-search'
import {
  getGeneralNavigationSearchEntries,
  getGeneralPaneSearchEntries,
  getGeneralPreviewTabsSearchEntry,
  getGeneralUpdatesCardSearchEntries,
  getGeneralWorkspaceSettingKeywords
} from './general-search'
import { GENERAL_SETTING_ANCHORS } from './general-setting-anchors'

describe('Remaining settings search keywords and gates across locales', () => {
  afterAll(async () => {
    await setRendererUiLanguage('en')
  })

  it('matches zh localized keywords and English fallbacks across migrated settings', async () => {
    await setRendererUiLanguage('zh')

    expect(getGeneralWorkspaceSettingKeywords(GENERAL_SETTING_ANCHORS.folder)).toContain('主机')
    expect(getGeneralWorkspaceSettingKeywords(GENERAL_SETTING_ANCHORS.folder)).toContain('覆盖')
    expect(getGeneralWorkspaceSettingKeywords(GENERAL_SETTING_ANCHORS.nesting)).toContain('嵌套')
    expect(getGeneralWorkspaceSettingKeywords(GENERAL_SETTING_ANCHORS.worktrees)).toContain('非 Orca')
    expect(getGeneralWorkspaceSettingKeywords(GENERAL_SETTING_ANCHORS.worktrees)).toContain('显示')
    expect(getGeneralWorkspaceSettingKeywords(GENERAL_SETTING_ANCHORS.openIn)).toContain('编辑')

    expect(matchesSettingsSearch('编辑', [getGeneralPreviewTabsSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('预览', getGeneralNavigationSearchEntries())).toBe(true)

    expect(matchesSettingsSearch('行为', [getAutomaticUpdatesSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('推迟', [getUpdateDelaySearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('供应链', [getUpdateDelaySearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('全部更新', [getRemoteServerUpdatesSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('发行说明', [getCheckForUpdatesSearchEntry()])).toBe(true)

    expect(matchesSettingsSearch('嵌套', getGeneralPaneSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('非 Orca', getGeneralPaneSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('剪贴板', getInputPaneSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('代理', getAdvancedNetworkSearchEntries())).toBe(true)
    expect(matchesSettingsSearch('持续时间', [getAgentCacheTimerDurationSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('登录', [getZcodeCliSetupSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('zcode', [getZcodeCliSetupSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('API 密钥', [getZcodeCliSetupSearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('supply chain', [getUpdateDelaySearchEntry()])).toBe(true)
    expect(matchesSettingsSearch('floating workspace', getFloatingWorkspaceSearchEntries())).toBe(
      true
    )
    expect(
      matchesSettingsSearch('browser', getFloatingWorkspaceSearchEntries({ includeBrowser: false }))
    ).toBe(false)
    expect(
      matchesSettingsSearch('browser', getFloatingWorkspaceSearchEntries({ includeBrowser: true }))
    ).toBe(true)
  })

  it('forwards conditional gates through buildSettingsNavigationMetadata and section helpers', async () => {
    const getSectionEntries = (
      sectionId: string,
      overrides: Partial<Parameters<typeof buildSettingsNavigationMetadata>[0]> = {}
    ) =>
      buildSettingsNavigationMetadata({
        isMac: true,
        isWindows: false,
        isWebClient: false,
        repos: [],
        ...overrides
      }).find((section) => section.id === sectionId)?.searchEntries ?? []

    await setRendererUiLanguage('zh')

    // Automatic updates: desktop only
    expect(
      matchesSettingsSearch('行为', getSectionEntries('general', { isWebClient: false }))
    ).toBe(true)
    expect(
      matchesSettingsSearch('行为', getSectionEntries('general', { isWebClient: true }))
    ).toBe(false)

    // Update delay: gated by showUpdateDelay
    expect(
      matchesSettingsSearch('供应链', getSectionEntries('general', { showUpdateDelay: true }))
    ).toBe(true)
    expect(
      matchesSettingsSearch('供应链', getSectionEntries('general', { showUpdateDelay: false }))
    ).toBe(false)
    expect(
      matchesSettingsSearch(
        '供应链',
        getGeneralUpdatesCardSearchEntries({ includeUpdateDelay: false })
      )
    ).toBe(false)

    // Remote server updates: gated by showRemoteServerUpdates
    expect(
      matchesSettingsSearch(
        '全部更新',
        getSectionEntries('general', { showRemoteServerUpdates: true })
      )
    ).toBe(true)
    expect(
      matchesSettingsSearch(
        '全部更新',
        getSectionEntries('general', { showRemoteServerUpdates: false })
      )
    ).toBe(false)

    // Agent cache timer duration: gated by promptCacheTimerEnabled
    expect(
      matchesSettingsSearch('持续时间', getSectionEntries('agents', { promptCacheTimerEnabled: true }))
    ).toBe(true)
    expect(
      matchesSettingsSearch(
        '持续时间',
        getSectionEntries('agents', { promptCacheTimerEnabled: false })
      )
    ).toBe(false)
    expect(
      matchesSettingsSearch(
        '持续时间',
        getAgentsPaneSearchEntries({ includeAgentCacheTimerDuration: false })
      )
    ).toBe(false)

    // ZCode CLI setup: gated by showZcodeCliSetup (defaults to !isWebClient)
    expect(
      matchesSettingsSearch(
        '通过 ZCode 使用 GLM',
        getSectionEntries('accounts', { isWebClient: false })
      )
    ).toBe(true)
    expect(
      matchesSettingsSearch(
        '通过 ZCode 使用 GLM',
        getSectionEntries('accounts', { isWebClient: true })
      )
    ).toBe(false)
    expect(
      matchesSettingsSearch(
        '通过 ZCode 使用 GLM',
        getSectionEntries('accounts', { isWebClient: false, showZcodeCliSetup: false })
      )
    ).toBe(false)
    expect(
      matchesSettingsSearch('zcode', getAccountsZcodePlanSearchEntries({ includeCliSetup: false }))
    ).toBe(false)
    expect(
      matchesSettingsSearch('zcode', getAccountsPaneSearchEntries({ includeZcodeCliSetup: true }))
    ).toBe(true)

    // Floating workspace browser keyword: desktop only
    expect(
      matchesSettingsSearch(
        'browser',
        getSectionEntries('floating-workspace', {
          floatingWorkspaceInSettings: true,
          isWebClient: false
        })
      )
    ).toBe(true)
    expect(
      matchesSettingsSearch(
        'browser',
        getSectionEntries('floating-workspace', {
          floatingWorkspaceInSettings: true,
          isWebClient: true
        })
      )
    ).toBe(false)
  })

  it('evaluates update delay visibility consistently for local mode and team policy', () => {
    expect(isUpdateDelaySettingVisible(null, undefined)).toBe(true)
    expect(isUpdateDelaySettingVisible({ automaticUpdateMode: 'off' }, undefined)).toBe(false)
    expect(
      isUpdateDelaySettingVisible({ automaticUpdateMode: 'off' }, { forceUpdates: true })
    ).toBe(true)
    expect(
      isUpdateDelaySettingVisible({ automaticUpdateMode: 'off' }, { updateDelayDays: 3 })
    ).toBe(true)
    expect(
      isUpdateDelaySettingVisible({ automaticUpdateMode: 'auto' }, { disableUpdates: true })
    ).toBe(false)
    expect(
      isUpdateDelaySettingVisible(
        { automaticUpdateMode: 'auto' },
        { disableUpdates: true, minimumVersion: '2.0.0' }
      )
    ).toBe(true)
  })

  it('evaluates ZCode CLI setup visibility for default destination host and WSL vs remote scopes', async () => {
    const runtimeEnvironments: Parameters<typeof isZcodeCliSetupVisible>[0]['runtimeEnvironments'] =
      [
        {
          id: 'wsl-ubuntu',
          orcadDeployment: {
            kind: 'wsl',
            distro: 'Ubuntu',
            localPort: 45123,
            remotePort: 45124
          }
        },
        {
          id: 'remote-ssh',
          orcadDeployment: {
            kind: 'ssh',
            sshTargetId: 'ssh-target-1',
            sshTargetGeneration: 1,
            localPort: 45125,
            remotePort: 45126
          }
        }
      ]
    const localHost = { kind: 'local' as const }
    const wslHost = { kind: 'environment' as const, environmentId: 'wsl-ubuntu' }
    const remoteHost = { kind: 'environment' as const, environmentId: 'remote-ssh' }

    // Palette (omitted pickedHost) uses the default destination host.
    expect(
      isZcodeCliSetupVisible({
        isWebClient: false,
        defaultHost: localHost,
        runtimeEnvironments
      })
    ).toBe(true)
    expect(
      isZcodeCliSetupVisible({
        isWebClient: false,
        defaultHost: remoteHost,
        runtimeEnvironments
      })
    ).toBe(false)
    expect(
      isZcodeCliSetupVisible({
        isWebClient: false,
        defaultHost: wslHost,
        runtimeEnvironments
      })
    ).toBe(true)

    // Explicit host selection: WSL uses local account ownership, remote server excludes CLI setup.
    expect(
      isZcodeCliSetupVisible({
        isWebClient: false,
        pickedHost: wslHost,
        defaultHost: localHost,
        runtimeEnvironments
      })
    ).toBe(true)
    expect(
      isZcodeCliSetupVisible({
        isWebClient: false,
        pickedHost: remoteHost,
        defaultHost: localHost,
        runtimeEnvironments
      })
    ).toBe(false)
    expect(
      isZcodeCliSetupVisible({
        isWebClient: false,
        pickedHost: localHost,
        defaultHost: remoteHost,
        runtimeEnvironments
      })
    ).toBe(true)

    // Web clients never show local ZCode CLI setup.
    expect(
      isZcodeCliSetupVisible({
        isWebClient: true,
        pickedHost: localHost,
        defaultHost: localHost,
        runtimeEnvironments
      })
    ).toBe(false)
    expect(
      isZcodeCliSetupVisible({
        isWebClient: true,
        pickedHost: wslHost,
        defaultHost: wslHost,
        runtimeEnvironments
      })
    ).toBe(false)

    // End-to-end Accounts section search honors the resolved visibility flag.
    await setRendererUiLanguage('zh')
    const wslAccountsEntries =
      buildSettingsNavigationMetadata({
        isMac: false,
        isWindows: true,
        isWebClient: false,
        repos: [],
        showZcodeCliSetup: isZcodeCliSetupVisible({
          isWebClient: false,
          pickedHost: wslHost,
          defaultHost: localHost,
          runtimeEnvironments
        })
      }).find((section) => section.id === 'accounts')?.searchEntries ?? []
    expect(matchesSettingsSearch('通过 ZCode 使用 GLM', wslAccountsEntries)).toBe(true)

    const defaultRemoteAccountsEntries =
      buildSettingsNavigationMetadata({
        isMac: true,
        isWindows: false,
        isWebClient: false,
        repos: [],
        showZcodeCliSetup: isZcodeCliSetupVisible({
          isWebClient: false,
          defaultHost: remoteHost,
          runtimeEnvironments
        })
      }).find((section) => section.id === 'accounts')?.searchEntries ?? []
    expect(matchesSettingsSearch('通过 ZCode 使用 GLM', defaultRemoteAccountsEntries)).toBe(
      false
    )
  })

  it('excludes local-only notification search entries on remote host scopes', async () => {
    await setRendererUiLanguage('en')
    const localHost = { kind: 'local' as const }
    const remoteHost = { kind: 'environment' as const, environmentId: 'remote-ssh' }

    const remoteNotificationsEntries =
      buildSettingsNavigationMetadata({
        isMac: true,
        isWindows: false,
        isWebClient: false,
        repos: [],
        showLocalNotifications: isLocalNotificationsPaneVisible({
          isWebClient: false,
          pickedHost: remoteHost,
          defaultHost: localHost
        })
      }).find((section) => section.id === 'notifications')?.searchEntries ?? []

    expect(matchesSettingsSearch('hidden workspaces', remoteNotificationsEntries)).toBe(false)
    expect(matchesSettingsSearch('Terminal bell', remoteNotificationsEntries)).toBe(true)

    const localNotificationsEntries =
      buildSettingsNavigationMetadata({
        isMac: true,
        isWindows: false,
        isWebClient: false,
        repos: [],
        showLocalNotifications: isLocalNotificationsPaneVisible({
          isWebClient: false,
          pickedHost: localHost,
          defaultHost: remoteHost
        })
      }).find((section) => section.id === 'notifications')?.searchEntries ?? []

    expect(matchesSettingsSearch('hidden workspaces', localNotificationsEntries)).toBe(true)
  })
})
