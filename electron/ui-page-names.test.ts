import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { switchAccountSource } from './account-source-switch'
import { customerSentence } from './agents/install-progress'
import { describeBrokenConfig, describeConfigReset } from './broken-config-advice'
import { activeProviderIds } from './catalog'
import { cliExitHintLines, macosFolderAccessHintLines } from './cli-exit-hint'
import { installGitAlongsideClaude } from './cli-install-service'
import { buildConnectionProbe, classifyConnectionResponse, type ConnectionCheckResult } from './connection-check'
import { updateDesktopNotification } from './desktop-notifications'
import { buildFeedbackSelfCheckLines } from './feedback-self-check'
import { gitMissingNotice } from './git-runtime'
import { previousLinuxHandoffFailureMessage } from './linux-update-handoff'
import { commandLineToolsShimNotice } from './macos-command-line-tools'
import type { PackageUi } from './package-ui'
import { platformCapabilitiesFor } from './platform-capabilities'
import { buildActivityNotificationMessage } from './platform/notifications'
import { resolveRelaySite } from './relay-sites'
import { buildStandingInstructionsContent } from './standing-instructions'
import { UnrecognizedDarwinCliError } from './tool-installation'
import { setPageNamesUi, uiPageNames } from './ui-page-names'
import { buildXingmangAiSkillLauncher } from './xingmang-ai-skill'

const root = path.join(__dirname, '..')

function readAll(pattern: string): string {
  return globSync(pattern, { cwd: root }).filter((file) => !/\.test\.tsx?$/.test(file)).map((file) => readFileSync(path.join(root, file), 'utf8')).join('\n')
}

const newSettings = readFileSync(path.join(root, 'xingmang/panels/app/settings.ts'), 'utf8')
const newInterface = [newSettings, ...['app/*.ts', 'pages/settings/*.tsx', 'pages/agents/*.tsx', 'pages/help/*.tsx'].map((pattern) => readAll(`xingmang/panels/${pattern}`))].join('\n')
const classicSettings = readAll('src/renderer-v2/registry/*.ts')
const classicInterface = readAll('src/renderer-v2/**/*.{ts,tsx}')

function settingsPagesIn(text: string): string[] {
  return [...text.matchAll(/「设置 › ([^」]+)」/g)].map(([, page]) => page!)
}

function namesIn(text: string): string[] {
  return [...text.matchAll(/「([^」]+)」/g)].map(([, name]) => name!).filter((name) => !name.startsWith('设置 › '))
}

async function switchSource(overrides: Partial<Parameters<typeof switchAccountSource>[0]>): Promise<string> {
  const switching = switchAccountSource({
    wasOfficial: () => true,
    createBackup: () => ({ id: 'backup' }),
    restoreBackup: () => undefined,
    writeAccountConfig: async () => undefined,
    writeOfficialConfig: async () => undefined,
    setOfficialPreference: async () => undefined,
    restoreOfficialCredentials: async () => undefined,
    checkConnection: async () => { throw new Error('unused') },
    officialLoginPresent: () => null,
    ...overrides,
  }, 'codex', 'account')
  return switching.then(({ message }) => message, (error: unknown) => error instanceof Error ? error.message : '')
}

function rollbackFailure(): Promise<string> {
  return switchSource({
    restoreBackup: () => { throw new Error('文件被占用') },
    writeAccountConfig: async () => { throw new Error('网络连接失败') },
  })
}

/** 换到星芒账号以后，自检的每一种没通过各说一句。 */
async function switchCheckSentences(): Promise<string[]> {
  const site = resolveRelaySite('solov')
  const written = {
    baseUrl: site.providerBaseUrls.codex, actualBaseUrl: site.providerBaseUrls.codex, exists: true, hasApiKey: true, matchesRelay: true,
    apiKey: 'sk-test', model: 'gpt-test', dataDirectory: '/home/user/.codex', dataDirectoryExists: true, files: [], updatedAt: null,
  }
  const blocked = [
    { exists: false }, { hasApiKey: false }, { actualBaseUrl: '' }, { baseUrl: 'https://other.test' }, { matchesRelay: false }, { codexProviderShadowed: true },
  ].map((broken) => {
    const build = buildConnectionProbe('codex', site, { ...written, ...broken })
    if (build.kind !== 'blocked') throw new Error('should not send anything')
    return { ...build.outcome, status: null }
  })
  const identity = { name: 'Codex CLI', protocol: 'openai-models', model: 'gpt-test' } as const
  const answered = ([
    [401, '无效的令牌'], [403, 'forbidden'], [404, 'model not found'], [407, 'unauthorized api key'], [404, 'missing'], [400, 'bad request'],
    [200, ''], [503, '当前分组 vip 下无可用渠道'], [403, 'token quota is not enough'], [402, '用户额度不足'],
  ] as const).map(([status, message]) => ({ ...classifyConnectionResponse(identity, status, message, { message }), status }))
  const checks = [...blocked, ...answered].map((outcome): ConnectionCheckResult => ({
    ...outcome, ok: false, provider: 'codex', siteId: 'solov', endpoint: null, model: null, detail: null, durationMs: 1, checkedAt: '',
  }))
  return Promise.all(checks.map((check) => switchSource({ checkConnection: async () => check })))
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

/** 不去设置、去别的页的那几句。 */
async function otherSentences(ui: PackageUi): Promise<string[]> {
  setPageNamesUi(ui)
  let gitNote = ''
  await installGitAlongsideClaude(async () => { throw new Error('没装上') }, (message) => { gitNote = message })
  const feedback = { report: null, now: new Date('2026-12-27T00:00:00.000Z') }
  return [
    await switchSource({}),
    ...await switchCheckSentences(),
    previousLinuxHandoffFailureMessage('installer', '1.0.1', false),
    previousLinuxHandoffFailureMessage('terminal', '1.0.1', false),
    ...([['cliUpdate', 'tools:1'], ['balance', 'balance:1'], ['announcement', 'promo:1'], ['announcement', 'promo-daily:1']] as const)
      .map(([kind, eventKey]) => buildActivityNotificationMessage(kind, eventKey).body),
    gitMissingNotice('win32'),
    gitMissingNotice('darwin'),
    commandLineToolsShimNotice('git'),
    gitNote,
    cliExitHintLines.normal[1]!,
    cliExitHintLines.unexpected[1]!,
    macosFolderAccessHintLines.unreadable[1]!,
    ...buildFeedbackSelfCheckLines({ ...feedback, readConnection: () => null }),
    buildFeedbackSelfCheckLines({ ...feedback, readConnection: () => ({ ok: true, layer: 'network', summary: '连接正常', checkedAt: '2026-12-26T00:00:00.000Z' }) })[0]!,
    buildXingmangAiSkillLauncher(null).split('\n').find((line) => line.startsWith('echo'))!,
    new UnrecognizedDarwinCliError(null).message,
  ]
}

/** 载入时就定下来的那几句：跟真的启动一样，先定界面再载入。 */
async function keySentences(ui: PackageUi): Promise<string[]> {
  vi.resetModules()
  const names = await import('./ui-page-names')
  names.setPageNamesUi(ui)
  const quota = await import('./account-key-quota')
  const { relayQuotaFailureMessages } = await import('./relay-quota-failure')
  const { managedKeyReplacementUnreadableRevokeMessage } = await import('./managed-key-replacement-store')
  const { linuxFolderAccessHintLines } = await import('./cli-exit-hint')
  const { describeToolSetupFailure } = await import('./account-tool-setup-plan')
  const { linuxTerminalFailureMessages } = await import('./linux-terminal')
  const { macosTerminalNotStartedMessage } = await import('./macos-platform')
  const { macosWorkspaceAccessDeniedMessage } = await import('./workspace-access')
  return [
    quota.managedKeyQuotaExhaustedMessage, quota.managedKeyStoppedMessage, quota.sub2ApiManagedKeyStoppedMessage, quota.inheritedKeyExpiredMessage,
    relayQuotaFailureMessages.keyLimit, managedKeyReplacementUnreadableRevokeMessage, linuxFolderAccessHintLines[1],
    ...activeProviderIds.map((provider) => describeToolSetupFailure(quota.inheritedKeyExpiredMessage, provider).reason),
    ...Object.values(linuxTerminalFailureMessages), macosTerminalNotStartedMessage, macosWorkspaceAccessDeniedMessage,
  ]
}

/** 登录、装好以后自动写密钥，停下来时会原样交给客户的那几句。 */
async function setupStops(ui: PackageUi) {
  vi.resetModules()
  const names = await import('./ui-page-names')
  names.setPageNamesUi(ui)
  const quota = await import('./account-key-quota')
  const { describeToolSetupFailure } = await import('./account-tool-setup-plan')
  const advice = await import('./broken-config-advice')
  return {
    describeToolSetupFailure,
    expired: quota.inheritedKeyExpiredMessage,
    messages: [
      quota.managedKeyStoppedMessage, quota.sub2ApiManagedKeyStoppedMessage, quota.managedKeyQuotaExhaustedMessage,
      `未能读取该工具原有的额度设置，本次未自动签发新密钥。${names.uiPageNames().keys.resetUnreadableLimit}。`,
      advice.describeBrokenConfig('Claude Code'),
      advice.describeBrokenConfig('Codex', '（第 120 行附近）'),
      advice.describeBrokenConfig('Grok CLI', '（第 120 行附近）'),
      advice.describeConfigReset('Codex', '星芒为 Codex 保存的配置无法读取'),
      advice.describeConfigReset('Grok CLI', 'Grok CLI 配置文件中的默认模型部分有误'),
    ],
  }
}

/** 只有经典界面才有的页和按钮。1.0 也有首页，但工具、余额、检查都不在那里；工具那边也没有光叫“打开”的按钮。 */
const classicPlaces = /首页|检查页|「检查」|工具卡片|个人中心|「运行环境」|「打开」/

/** 不是星芒里的名字：历史账号官网和 Mac 自带的。 */
const namesElsewhere = ['API 密钥', '编辑', '命令行开发者工具', '系统设置 → 隐私与安全性 → 文件和文件夹', '系统设置 › 隐私与安全性 › 文件和文件夹', '星芒AI管理工具', '终端', '文稿', '桌面', '下载']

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

  it('sends a customer of the new interface to no page only the classic one has', async () => {
    const said = [...await otherSentences('1.0'), ...await keySentences('1.0')]
    expect(said.filter((sentence) => classicPlaces.test(sentence))).toEqual([])
    // 这一页不会拿密钥试连，话里不能让人以为会。
    expect(said.filter((sentence) => sentence.includes('自检未完成'))).toEqual([expect.stringContaining('检查网络和配置')])
    // 先去系统设置放行，再回来打开。
    const [denied] = said.filter((sentence) => sentence.startsWith('Mac 未允许星芒访问'))
    expect(denied).toMatch(/请打开「系统设置 .+然后再次点击「在终端中打开」或「开始使用」。$/)
    const missing = said.flatMap((sentence) => [
      ...settingsPagesIn(sentence).filter((page) => !newSettings.includes(`label: '${page}'`)),
      ...namesIn(sentence).filter((name) => !namesElsewhere.includes(name) && !newInterface.includes(name)),
    ])
    expect(missing).toEqual([])
  })

  it('passes on the next step when a key or a config stops the automatic setup', async () => {
    const { describeToolSetupFailure, messages } = await setupStops('1.0')
    expect(messages[0]).toContain('「设置 › API Key」')
    for (const message of messages) expect(describeToolSetupFailure(message, 'codex')).toEqual({ reason: message, action: 'retry' })
  })

  it('names the button that really asks about replacing an expired key, tool by tool', async () => {
    const { describeToolSetupFailure, expired } = await setupStops('1.0')
    // Codex、Claude Code 的“开始使用”是去首页对话，不会问；Grok 和 Codex 桌面端没有“在终端中打开”。
    const buttons = Object.fromEntries(activeProviderIds.map((provider) => {
      const { reason, action } = describeToolSetupFailure(`同步失败：${expired}`, provider)
      expect(action).toBe('confirm-key')
      return [provider, namesIn(reason)]
    }))
    expect(buttons).toEqual({
      claude: ['AI 智能体', '管理', '在终端中打开'],
      codex: ['AI 智能体', '管理', '在终端中打开', '开始使用'],
      grok: ['AI 智能体', '开始使用'],
    })
    // 换账号来源没成时直接说的是这句，那时已经退回原来的来源，没有东西可以确认。
    expect(expired).toBe('原密钥已过有效期，本次未自动更换。如需继续使用，请联系客服。')
  })

  it('keeps the classic names while the classic interface is the one in use', async () => {
    const said = await sentences('classic')
    expect([...new Set(said.flatMap(settingsPagesIn))].sort()).toEqual(['备份迁移', '启动关闭', '工具管理', '版本更新'].sort())
    for (const sentence of said) {
      for (const page of settingsPagesIn(sentence)) expect(classicSettings, sentence).toContain(page)
      for (const name of namesIn(sentence)) expect(classicInterface, sentence).toContain(name)
    }
    for (const sentence of [...await otherSentences('classic'), ...await keySentences('classic')]) {
      for (const name of namesIn(sentence)) expect([...namesElsewhere, classicInterface].some((known) => known.includes(name)), sentence).toBe(true)
    }
  })

  it('stays short enough for the tools page to show it instead of its fallback', async () => {
    setPageNamesUi('1.0')
    for (const advice of [describeBrokenConfig('Claude Code', '（第 120 行附近）'), describeBrokenConfig('Grok CLI', '（第 120 行附近）'), await rollbackFailure()]) {
      const message = `切回官方账号未完成：${advice}已恢复到切换前的配置。`
      expect(customerSentence(message, '没有显示原话')).toBe(message)
    }
    for (const message of [...await switchCheckSentences(), ...await keySentences('1.0')]) {
      expect(customerSentence(message, '没有显示原话')).toBe(message)
      expect(customerSentence(`未能打开 Claude Code：${message}`, '没有显示原话')).toContain(message)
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

  it('names no page only the classic interface has, except where the new one never says it', () => {
    const elsewhere: ReadonlyArray<readonly [file: string, words: string, reason: string]> = [
      ['account-key-quota.ts', '请先在首页配置该工具', '1.0 不能给单个工具设额度上限'],
      ['bootstrap/codex-remote.ts', '请先在首页完成安装', '经典界面的手机遥控，1.0 开着时不让用'],
      ['codex-desktop-service.ts', '再在首页点击「打开」', '1.0 打开桌面端时不看这一句'],
      ['codex-desktop-service.ts', '请先在首页点击「安装」完成安装', '1.0 没有重置桌面端'],
      ['claude-desktop-config.ts', '再从此处点击「打开」即可生效', '1.0 替客户连好以后不看这一句'],
      ['ipc/handlers/launch.ts', '可以再点一次「打开」，自己选一个文件夹', '1.0 选文件夹都带着 firstOpen，走不到这里'],
      ['codex-responses-probe.ts', '请在首页重新准备 Codex 后重试', '经典界面检查页的“Codex 干活检查”'],
      ['config-save-service.ts', '请先点击首页的「启用」', '1.0 没有这两个开关'],
      ['external-client-connection.ts', '首页', '经典界面检查页和配置窗口才说，1.0 不看下一步'],
      ['macos-git-install.ts', '请点击首页右上角的「重新检测」', '1.0 只看装没装上'],
      ['new-api-client.ts', '请在其个人中心「账号安全」中', '说的是其他电脑和网页'],
      ['provider-launch-service.ts', '请先在首页更新 Codex 桌面端', '1.0 没有切换中文界面'],
      ['xingmang-ai-skill.ts', '请在首页「运行环境」中完成安装后，点击「重新同步」', '1.0 不看这一句'],
      ['config-save-service.ts', '首页留着「立即修复」', '只进日志'],
      ['first-run/first-run-service.ts', '读取首页工具状态失败', '只进日志'],
      ['ipc-channel-policy.ts', "label: '检查页", '只进日志'],
      ['codex-desktop-service.ts', '点「打开」以后换过账号', '只进日志'],
      ['ipc/handlers/launch.ts', '打开后在首页提醒', '只进日志'],
      ['provider-launch-service.ts', '打开后在首页提醒', '只进日志'],
      ['windows-cli-shell-access.ts', '从星芒首页「打开」不受影响', '只进日志'],
      ['desktop-control/command-words.ts', "'首页', '末页'", '翻页按钮上的字'],
    ]
    const used = new Set<number>()
    const found = globSync('**/*.ts', { cwd: __dirname }).map((file) => file.replaceAll('\\', '/')).filter((file) => !file.includes('.test') && file !== 'ui-page-names.ts')
      .flatMap((file) => readFileSync(path.join(__dirname, file), 'utf8').split('\n')
        .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line) && !line.includes('.connectionStep(') && classicPlaces.test(line.replace(/\s\/\/ .*$|\/\*.*?\*\//g, '')))
        .filter((line) => {
          const known = elsewhere.findIndex(([where, words]) => where === file && line.includes(words))
          used.add(known)
          return known < 0
        })
        .map((line) => `${file}: ${line.trim()}`))
    expect(found).toEqual([])
    // 话改了或者删了，上面那一行也要跟着去掉。
    expect(elsewhere.filter((_entry, index) => !used.has(index))).toEqual([])
  })
})

it('decides which interface is open before the main process loads', () => {
  const entry = readFileSync(path.join(__dirname, 'platform/desktop-entry.ts'), 'utf8')
  const decided = entry.indexOf('setPageNamesUi(uiMode.activeUi)')
  expect(decided).toBeGreaterThan(0)
  expect(decided).toBeLessThan(entry.indexOf("require('../main')"))
  // 有几句是载入时就定下来的。比 main 先载入的文件里，只有通知那份用到页名，它是说的时候才取。
  const loaded = new Set<string>()
  function follow(file: string): void {
    if (loaded.has(file) || !existsSync(file)) return
    loaded.add(file)
    for (const [, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from '(\.[^']+)'/gm)) follow(path.join(path.dirname(file), `${from}.ts`))
  }
  follow(path.join(__dirname, 'platform/desktop-entry.ts'))
  const early = [...loaded].filter((file) => readFileSync(file, 'utf8').includes('uiPageNames()')).map((file) => path.basename(file))
  expect(early.sort()).toEqual(['notifications.ts', 'ui-page-names.ts'])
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
