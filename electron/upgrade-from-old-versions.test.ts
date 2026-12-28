import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { resolveUiShellSelection } from './bootstrap/ui-services'
import { runCodexContextLimitsMigration } from './codex-config-migration'
import { inspectProviderConfig } from './config-files'
import { createLastRunVersionStore, hasPriorRunRecord, resolveInstalledRelease } from './installed-release'
import { recoverPendingToolRoutes } from './tool-route-recovery'
import { writeUiTrialPreference } from './ui-trial-preference'
import { seedAccounts } from './upgrade-from-old-versions-accounts.test-support'
import { seedHistory } from './upgrade-from-old-versions-history.test-support'
import { seedMedia } from './upgrade-from-old-versions-media.test-support'

// 只重开本地存储和界面入口，不允许进入系统凭据、网络或真实窗口。
vi.mock('electron', () => ({}))

// 旧格式取自 0.2.9 定版 73bfeffdb、v0.2.19 679fdcb56、v0.2.27 8c0e8e8f9。
// 一份用户目录切换两次界面，不重建旧数据，也不要求 CI 拉历史标签。
const versions = ['0.2.9', '0.2.19', '0.2.27'] as const
type OldVersion = typeof versions[number]

async function seedSettings(root: string, workspace: string, version: OldVersion) {
  await fs.mkdir(workspace, { recursive: true })
  const settings = {
    version: 2, workspace, theme: 'dark', uiSkin: 'obsidian', uiScale: '110', closeBehavior: 'tray',
    checkUpdatesOnStartup: false, runDiagnosticsOnStartup: true, crashReporting: false,
    relaySiteId: 'solov', mirrorPolicy: 'official-first',
    ...(version === '0.2.9' ? {} : {
      relayEndpointIds: { solov: 'primary', 'solov-api': 'direct' }, autoUpdate: false, hardwareAcceleration: false,
    }),
    ...(version === '0.2.27' ? { workspaceChosenAt: 1790000000000, standingInstructions: '先读项目说明。' } : {}),
  }
  const file = path.join(root, 'settings.json')
  await fs.writeFile(file, JSON.stringify(settings, null, 2))
  const filePath = path.join(root, 'last-run-version.json')
  // 0.2.9 没有版本记录，启动时只能凭 settings.json 辨认老用户。
  if (version !== '0.2.9') await fs.writeFile(filePath, JSON.stringify({ version: 1, lastRunVersion: version }))

  return async (phase: 'upgrade' | 'classic' | 'reopen') => {
    const last = createLastRunVersionStore({ filePath })
    const release = resolveInstalledRelease({
      currentVersion: '1.0.0', recordedVersion: last.read(), hadPriorRun: hasPriorRunRecord(root), notes: null,
    })
    expect(release.justUpdated).toBe(phase === 'upgrade')
    expect(release.previousVersion).toBe(phase === 'upgrade' ? (version === '0.2.9' ? null : version) : '1.0.0')
    if (phase === 'upgrade') await last.write('1.0.0')

    const store = new AppSettingsStore(file, path.dirname(workspace))
    await store.normalize()
    const expected = {
      ...settings,
      ...(phase !== 'upgrade' ? { reducedMotion: true } : {}),
      ...(phase === 'reopen' ? { closeBehavior: 'quit' } : {}),
    }
    expect(store.read()).toMatchObject(expected)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject(expected)
    if (phase === 'upgrade') await store.update({ version: 2, reducedMotion: true })
    if (phase === 'classic') await store.update({ version: 2, closeBehavior: 'quit' })
  }
}

async function seedTools(root: string, userHome: string, version: OldVersion) {
  const roots = { userHome, codexHome: path.join(userHome, '.codex') }
  const claude = path.join(userHome, '.claude')
  await fs.mkdir(roots.codexHome, { recursive: true })
  await fs.mkdir(claude, { recursive: true })
  // 三版的 codex-config-migration.ts 相同。固定老标记，若新版换了标记名又删一次用户手填的上限，要报错。
  const identity = process.platform === 'win32' ? roots.codexHome.toLowerCase() : roots.codexHome
  const hash = createHash('sha256').update(identity).digest('hex')
  await fs.mkdir(path.join(root, 'migrations'))
  await fs.writeFile(path.join(root, 'migrations', `codex-context-limits-v1-${hash}.json`), '{"version":1,"completed":true}\n')
  const config = [
    '# 保留我的注释和换行', 'model_provider = "XingmangAI"', 'model = "gpt-5.5"',
    'model_context_window = 128000', 'approval_policy = "on-request"',
    ...(version === '0.2.27' ? ['web_search = "live"'] : []),
    '', '[model_providers.XingmangAI]', version === '0.2.9' ? 'name = "XingmangAI"' : 'name = "OpenAI"',
    'base_url = "https://xm.solov.cc/v1"', 'wire_api = "responses"', 'requires_openai_auth = true',
    ...(version === '0.2.9' ? [] : ['supports_websockets = false']),
    '', '[profiles.personal]', 'model_reasoning_effort = "low"', '',
  ].join('\r\n')
  const files = new Map([
    [path.join(roots.codexHome, 'config.toml'), config],
    [path.join(roots.codexHome, 'auth.json'), '{ "OPENAI_API_KEY": "sk-fixture-solov-codex" }\n'],
    [path.join(claude, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://custom.example.test', ANTHROPIC_AUTH_TOKEN: 'fixture-only', MY_FLAG: '中文' },
      model: 'claude-opus-4-6', permissions: { deny: ['Read(./private/**)'] },
    }, null, 4) + '\n'],
  ])
  for (const [file, content] of files) await fs.writeFile(file, content)

  return async () => {
    expect(await recoverPendingToolRoutes(root, roots)).toEqual({ protected: [], restored: [] })
    expect(await runCodexContextLimitsMigration(root, roots)).toMatchObject({ skipped: true, files: [] })
    expect(inspectProviderConfig('codex', roots)).toMatchObject({
      matchesRelay: true, model: 'gpt-5.5', apiKey: 'sk-fixture-solov-codex',
    })
    expect(inspectProviderConfig('claude', roots)).toMatchObject({
      matchesRelay: false, model: 'claude-opus-4-6', actualBaseUrl: 'https://custom.example.test',
    })
    for (const [file, content] of files) expect(await fs.readFile(file)).toEqual(Buffer.from(content))
  }
}

describe('upgrading an existing desktop profile', () => {
  it.each(versions)('keeps the %s profile through 1.0, classic and 1.0 again', async version => {
    const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'xm-up-'))
    try {
      const root = path.join(temp, 'userData')
      const home = path.join(temp, 'home')
      await fs.mkdir(root)
      const settings = await seedSettings(root, path.join(home, '我的 项目'), version)
      const tools = await seedTools(root, home, version)
      const accounts = await seedAccounts(root, version)
      const history = await seedHistory(root, version)
      const media = await seedMedia(root, version)
      for (const phase of ['upgrade', 'classic', 'reopen'] as const) {
        const ui = phase === 'classic' ? 'classic' : '1.0'
        if (phase !== 'upgrade') await writeUiTrialPreference(root, ui)
        const { activeUi } = resolveUiShellSelection({
          isPackaged: true, metadata: { xingmangUi: '1.0', xingmangTestingBuild: true },
          userDataDirectory: root, appRootDirectory: temp, mainDirectory: path.join(temp, 'dist-electron'),
        })
        expect(activeUi).toBe(ui)
        await settings(phase)
        await accounts(phase)
        await history(phase)
        await media(phase)
        await tools()
      }
    } finally {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 })
    }
  })
})
