import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { switchAccountSource } from './account-source-switch'
import { customerSentence } from './agents/install-progress'
import { describeBrokenConfig, describeConfigReset } from './broken-config-advice'
import { updateDesktopNotification } from './desktop-notifications'
import type { PackageUi } from './package-ui'
import { platformCapabilitiesFor } from './platform-capabilities'
import { buildStandingInstructionsContent } from './standing-instructions'
import { setPageNamesUi, uiPageNames } from './ui-page-names'

const root = path.join(__dirname, '..')

function readAll(pattern: string): string {
  return globSync(pattern, { cwd: root }).filter((file) => !/\.test\.tsx?$/.test(file)).map((file) => readFileSync(path.join(root, file), 'utf8')).join('\n')
}

const newSettings = readFileSync(path.join(root, 'xingmang/panels/app/settings.ts'), 'utf8')
const newInterface = [newSettings, ...['app/*.ts', 'pages/settings/*.tsx', 'pages/agents/*.tsx'].map((pattern) => readAll(`xingmang/panels/${pattern}`))].join('\n')
const classicSettings = readAll('src/renderer-v2/registry/*.ts')
const classicInterface = readAll('src/renderer-v2/**/*.{ts,tsx}')

function settingsPagesIn(text: string): string[] {
  return [...text.matchAll(/「设置 › ([^」]+)」/g)].map(([, page]) => page!)
}

function namesIn(text: string): string[] {
  return [...text.matchAll(/「([^」]+)」/g)].map(([, name]) => name!).filter((name) => !name.startsWith('设置 › '))
}

async function rollbackFailure(): Promise<string> {
  const switching = switchAccountSource({
    wasOfficial: () => true,
    createBackup: () => ({ id: 'backup' }),
    restoreBackup: () => { throw new Error('文件被占用') },
    writeAccountConfig: async () => { throw new Error('网络连接失败') },
    writeOfficialConfig: async () => undefined,
    setOfficialPreference: async () => undefined,
    restoreOfficialCredentials: async () => undefined,
    checkConnection: async () => { throw new Error('unused') },
    officialLoginPresent: () => null,
  }, 'codex', 'account')
  return switching.then(() => '', (error: unknown) => error instanceof Error ? error.message : '')
}

/** 两边界面都会用到的那几句，照当前的界面说一遍。 */
async function sentences(ui: PackageUi): Promise<string[]> {
  setPageNamesUi(ui)
  const linux = { currentVersion: '1.0.0', availableVersion: '1.0.1', installMethod: 'system-installer', error: null }
  const updates = [
    updateDesktopNotification({ ...linux, phase: 'downloaded' } as never),
    updateDesktopNotification({ ...linux, phase: 'available' } as never, true),
    updateDesktopNotification({ ...linux, installMethod: undefined, phase: 'downloaded' } as never),
    updateDesktopNotification({ ...linux, installMethod: undefined, phase: 'downloaded', installNeedsAdminPassword: true } as never),
  ].map((notice) => notice!.body)
  const instructions = buildStandingInstructionsContent(null, '请用中文') as string
  return [
    await rollbackFailure(),
    describeBrokenConfig('Codex', '（第 3 行附近）'),
    describeBrokenConfig('Claude Code'),
    describeBrokenConfig('Grok CLI', '（第 3 行附近）'),
    describeConfigReset('Grok CLI', 'Grok CLI 配置文件中的默认模型部分有误'),
    describeConfigReset('Codex', '星芒为 Codex 保存的配置无法读取'),
    `可在${uiPageNames().closeBehavior}中修改`,
    ...updates,
    instructions.split('\n')[0]!,
  ]
}

afterEach(() => setPageNamesUi('classic'))

describe('page names in what the main process says', () => {
  it('sends a customer of the new interface only to pages and buttons it really has', async () => {
    const said = await sentences('1.0')
    expect(said.filter((sentence) => settingsPagesIn(sentence).length > 0)).toHaveLength(said.length - 1)
    const missing = said.flatMap((sentence) => [
      ...settingsPagesIn(sentence).filter((page) => !newSettings.includes(`label: '${page}'`)),
      ...namesIn(sentence).filter((name) => !newInterface.includes(name)),
    ])
    expect(missing).toEqual([])
  })

  it('keeps the classic names while the classic interface is the one in use', async () => {
    const said = await sentences('classic')
    expect([...new Set(said.flatMap(settingsPagesIn))].sort()).toEqual(['备份迁移', '启动关闭', '工具管理', '版本更新'].sort())
    for (const sentence of said) {
      for (const page of settingsPagesIn(sentence)) expect(classicSettings, sentence).toContain(page)
      for (const name of namesIn(sentence)) expect(classicInterface, sentence).toContain(name)
    }
  })

  it('stays short enough for the tools page to show it instead of its fallback', async () => {
    setPageNamesUi('1.0')
    for (const advice of [describeBrokenConfig('Claude Code', '（第 120 行附近）'), describeBrokenConfig('Grok CLI', '（第 120 行附近）'), await rollbackFailure()]) {
      const message = `切回官方账号未完成：${advice}已恢复到切换前的配置。`
      expect(customerSentence(message, '没有显示原话')).toBe(message)
    }
  })

  it('names no settings page that the new interface lacks, except where only the classic one can say it', () => {
    const elsewhere: Record<string, string> = {
      'ui-page-names.ts': '两边的叫法都在这里',
      'config-save-service.ts': '只有经典界面首页的“立即修复”会显示，1.0 里只进日志',
      'ipc/handlers/acceleration.ts': '经典界面加速页的通道，1.0 没有登记',
      'cli-install-service.ts': '要有网络加速才说',
      'platform/notifications.ts': '要有网络加速才说',
      'tray-acceleration.ts': '要有网络加速才说',
    }
    // 网络加速哪天在 1.0 里重新开了，上面后三处要换成它在 1.0 里的叫法。
    for (const platform of ['win32', 'darwin', 'linux'] as const) expect(platformCapabilitiesFor(platform).acceleration).toBe(false)
    const found = globSync('**/*.ts', { cwd: __dirname }).map((file) => file.replaceAll('\\', '/')).filter((file) => {
      if (file.includes('.test')) return false
      const code = readFileSync(path.join(__dirname, file), 'utf8').split('\n').filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line)).join('\n')
      return settingsPagesIn(code).some((page) => !newSettings.includes(`label: '${page}'`))
    })
    expect(found.sort()).toEqual(Object.keys(elsewhere).sort())
  })
})

it('decides which interface is open before the main process loads', () => {
  const entry = readFileSync(path.join(__dirname, 'platform/desktop-entry.ts'), 'utf8')
  const decided = entry.indexOf('setPageNamesUi(uiMode.activeUi)')
  expect(decided).toBeGreaterThan(0)
  expect(decided).toBeLessThan(entry.indexOf("require('../main')"))
})

describe('the block written into the tools instruction files', () => {
  it('is still one block after the customer changes interfaces', () => {
    const own = '# 我自己的说明\n\n'
    const classic = buildStandingInstructionsContent(own, '请用中文') as string
    expect(classic).toContain('「设置 › 工具管理」')
    setPageNamesUi('1.0')
    const renamed = buildStandingInstructionsContent(classic, '请用中文') as string
    expect(renamed.match(/（开始）/g)).toHaveLength(1)
    expect(renamed.startsWith(own)).toBe(true)
    expect(renamed).toContain('「设置 › 对话偏好」')
    expect(renamed).not.toContain('工具管理')
    expect(buildStandingInstructionsContent(renamed, '请用中文')).toBeNull()
    expect(buildStandingInstructionsContent(renamed, '')).toBe(own)
    expect(buildStandingInstructionsContent(classic, '')).toBe(own)
  })
})
