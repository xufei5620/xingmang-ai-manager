import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { defaultAppSettings, normalizeAppSettings, readAppSettings, writeAppSettings } from './app-settings'
import { CodexRemoteStore, emptyCodexRemoteSettings } from './codex-remote-store'
import { createPreferenceStore, defaultPreferences } from './desktop-control/preferences'
import { PlatformSettingsStore } from './platform/settings-store'
import { registerCanvasTests } from './stored-files-damage-canvas.test-support'
import { registerChatTests } from './stored-files-damage-chat.test-support'
import { damageFile, damageSuite, fakeStorage, knownOverwrite } from './stored-files-damage-fixtures.test-support'
import { registerMediaTests } from './stored-files-damage-media.test-support'
import { registerNoticeTests } from './stored-files-damage-notices.test-support'
import { registerPersonalTests } from './stored-files-damage-personal.test-support'
import { registerPreferenceTests } from './stored-files-damage-preferences.test-support'
import { registerTeamTests } from './stored-files-damage-team.test-support'
import { registerWorkTests } from './stored-files-damage-works.test-support'
import { readUiTrialPreferenceSync, uiTrialPreferencePath, writeUiTrialPreference } from './ui-trial-preference'

vi.mock('electron', () => ({
  app: {}, dialog: {}, session: {}, shell: {}, clipboard: {}, ClipboardItem: class {},
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, WebContentsView: class {},
}))

damageSuite('application settings with a usable backup', async (root, kind) => {
  const file = path.join(root, 'settings.json')
  const backup = { ...defaultAppSettings(root), sidebarMoreExpanded: true as const }
  const current = { ...backup, theme: 'dark' as const }
  await writeAppSettings(file, backup)
  await writeAppSettings(file, current)
  expect(readAppSettings(file, root)).toEqual(current)
  const damaged = await damageFile(file, kind)
  const expected = kind === 'unknown' ? current : backup
  expect(readAppSettings(file, root)).toEqual(expected)
  expect(await readFile(file)).toEqual(damaged)
  // main.ts normalizes once even if the user never opens Settings.
  const result = await normalizeAppSettings(file, root)
  expect(result.settings).toEqual(expected)
  expect(readAppSettings(file, root)).toEqual(expected)
  if (kind === 'unknown') {
    expect(await readFile(file + '.bak')).toEqual(damaged)
  } else {
    expect(readAppSettings(file + '.bak', root)).toEqual(backup)
  }
})

damageSuite('application settings backup', async (root, kind) => {
  const file = path.join(root, 'settings.json')
  const previous = { ...defaultAppSettings(root), theme: 'dark' as const }
  const current = { ...previous, runDiagnosticsOnStartup: true }
  await writeAppSettings(file, previous)
  await writeAppSettings(file, current)
  const damaged = await damageFile(file + '.bak', kind)
  expect((await normalizeAppSettings(file, root)).settings).toEqual(current)
  expect(await readFile(file + '.bak')).toEqual(damaged)
  await damageFile(file, 'truncated')
  expect(readAppSettings(file, root)).toEqual(kind === 'unknown' ? previous : defaultAppSettings(root))
  expect(await readFile(file + '.bak')).toEqual(damaged)
})

for (const backup of [true, false]) {
  knownOverwrite('startup normalization ' + (backup ? 'with a backup' : 'without a backup'), async root => {
    const file = path.join(root, 'settings.json')
    const previous = { ...defaultAppSettings(root), runDiagnosticsOnStartup: true }
    if (backup) await writeAppSettings(file, previous)
    await writeAppSettings(file, { ...defaultAppSettings(root), theme: 'dark' })
    const newer = await damageFile(file, 'future', { newer: 3 })
    expect(readAppSettings(file, root)).toEqual(backup ? previous : defaultAppSettings(root))
    await normalizeAppSettings(file, root)
    return (await readFile(file)).equals(newer)
  })
}

knownOverwrite('settings backup rotation after a change', async root => {
  const file = path.join(root, 'settings.json')
  const initial = defaultAppSettings(root)
  await writeAppSettings(file, initial)
  await writeAppSettings(file, { ...initial, theme: 'dark' })
  const newer = await damageFile(file + '.bak', 'future')
  await writeAppSettings(file, { ...initial, runDiagnosticsOnStartup: true })
  return (await readFile(file + '.bak')).equals(newer)
})

damageSuite('platform appearance and notification preferences', async (root, kind) => {
  const file = path.join(root, 'platform-settings.json')
  const store = new PlatformSettingsStore(file)
  const saved = await store.update({ themePreference: 'dark', highContrast: true })
  expect(store.read()).toEqual(saved)
  const damaged = await damageFile(file, kind)
  if (kind === 'unknown') {
    expect(store.read()).toEqual(saved)
  } else {
    const message = kind === 'future' ? /版本或字段无法识别/ : /无法读取，原文件已保留/
    expect(() => store.read()).toThrow(message)
    await expect(store.update({ highContrast: false })).rejects.toThrow(message)
  }
  expect(await readFile(file)).toEqual(damaged)
})

damageSuite('choice of interface', async (root, kind) => {
  await writeUiTrialPreference(root, 'classic')
  expect(readUiTrialPreferenceSync(root)).toBe('classic')
  const file = uiTrialPreferencePath(root)
  const damaged = await damageFile(file, kind)
  expect(readUiTrialPreferenceSync(root)).toBe(kind === 'unknown' ? 'classic' : null)
  expect(await readFile(file)).toEqual(damaged)
})

knownOverwrite('switching interfaces', async root => {
  await writeUiTrialPreference(root, 'classic')
  const file = uiTrialPreferencePath(root)
  const newer = await damageFile(file, 'future')
  expect(readUiTrialPreferenceSync(root)).toBeNull()
  await writeUiTrialPreference(root, '1.0')
  return (await readFile(file)).equals(newer)
})

damageSuite('per-account desktop control preferences', async (root, kind) => {
  const directory = path.join(root, 'desktop-control')
  const owner = { siteId: 'xm', userId: 7 }
  const file = path.join(directory, 'xm-7.json')
  const store = createPreferenceStore(directory)
  const saved = { enabled: true, openedBefore: true, pauseOnInput: false }
  await store.update(owner, () => saved)
  expect(await store.read(owner)).toEqual(saved)
  const damaged = await damageFile(file, kind)
  expect(await store.read(owner)).toEqual(kind === 'unknown' ? saved : defaultPreferences)
  expect(await readFile(file)).toEqual(damaged)
})

damageSuite('remote workspace settings', async (root, kind) => {
  const directory = path.join(root, 'codex-remote')
  const file = path.join(directory, 'settings.json')
  const saved = await new CodexRemoteStore(directory, fakeStorage).updateSettings(settings => {
    settings.workspaceDirectory = root
  })
  expect(saved.workspaceDirectory).toBe(root)
  const damaged = await damageFile(file, kind)
  const reopened = new CodexRemoteStore(directory, fakeStorage)
  expect(await reopened.readSettings()).toEqual(kind === 'unknown' ? saved : emptyCodexRemoteSettings())
  expect(await readFile(file)).toEqual(damaged)
})

knownOverwrite('changing desktop control preferences', async root => {
  const directory = path.join(root, 'desktop-control')
  const owner = { siteId: 'xm', userId: 7 }
  const file = path.join(directory, 'xm-7.json')
  await createPreferenceStore(directory).update(owner, prefs => ({ ...prefs, openedBefore: true }))
  const newer = await damageFile(file, 'future')
  await createPreferenceStore(directory).update(owner, prefs => ({ ...prefs, pauseOnInput: false }))
  return (await readFile(file)).equals(newer)
})

knownOverwrite('changing remote workspace settings', async root => {
  const directory = path.join(root, 'codex-remote')
  const file = path.join(directory, 'settings.json')
  await new CodexRemoteStore(directory, fakeStorage).updateSettings(settings => { settings.lastApprovalNumber = 8 })
  const newer = await damageFile(file, 'future')
  await new CodexRemoteStore(directory, fakeStorage).updateSettings(settings => { settings.workspaceDirectory = root })
  return (await readFile(file)).equals(newer)
})

registerPersonalTests()
registerTeamTests()
registerChatTests()
registerCanvasTests()
registerMediaTests()
registerNoticeTests()
registerPreferenceTests()
registerWorkTests()
