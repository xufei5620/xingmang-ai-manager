import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { switchAccountSource } from './account-source-switch'
import { customerSentence } from './agents/install-progress'
import { buildApplicationTrayMenu, type TrayUpdateEntry } from './application-tray'
import { quitInstallPrompt } from './auto-update-install'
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
import { setPageNamesUi, uiPageNames, type UiPageNames } from './ui-page-names'
import { isInNewInterface, readNewInterfaceNames, readQuotedNames, spokenNames } from './ui-page-names.test-support'
import { buildInstallPrompt } from './update-install-prompt'
import { buildXingmangAiSkillLauncher } from './xingmang-ai-skill'

const root = path.join(__dirname, '..')

function readAll(pattern: string): string {
  return globSync(pattern, { cwd: root }).filter((file) => !/\.test\.tsx?$/.test(file)).map((file) => readFileSync(path.join(root, file), 'utf8')).join('\n')
}

const newInterface = readNewInterfaceNames()
const classicSettings = readAll('src/renderer-v2/registry/*.ts')
const classicInterface = readAll('src/renderer-v2/**/*.{ts,tsx}')

function settingsPagesIn(text: string): string[] {
  return [...text.matchAll(/「设置 › ([^」]+)」/g)].map(([, page]) => page!)
}

function namesIn(text: string): string[] {
  return [...text.matchAll(/「([^」]+)」/g)].map(([, name]) => name!).filter((name) => !name.startsWith('设置 › '))
}

/** 话里提到、1.0 却没有的名字。 */
function missingFromNewInterface(sentences: readonly string[], elsewhere: readonly string[] = []): string[] {
  return sentences.flatMap((sentence) => spokenNames(sentence).filter((spoken) => !elsewhere.includes(spoken.name) && !isInNewInterface(spoken, newInterface)).map(({ name }) => `${name}：${sentence}`))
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
    macosFolderAccessHintLines.unreachable[1]!,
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

/** 检测修复、打开和安装没成、更新没装上时，1.0 会原样显示的那几句。 */
async function troubleSentences(ui: PackageUi) {
  vi.resetModules()
  const names = await import('./ui-page-names')
  names.setPageNamesUi(ui)
  const { certificateTrustSummaries } = await import('./certificate-trust-probe')
  const { dnsCheckOutcome } = await import('./diagnostics-dns-check')
  const { proxySoftwareOutcome, proxySoftwareSummaries } = await import('./diagnostics-proxy-software-check')
  const { toolLaunchFailureMessage } = await import('./failure-wording')
  const { describeCodexDesktopLaunchFailure } = await import('./codex-desktop-service')
  const { externalClientWingetUnavailableHint } = await import('./external-client-runtime')
  const { describeConfigurationConflict } = await import('./configuration-conflict')
  const { updateHandoffBlockedMessage } = await import('./updater')
  const wrongLine = (platform: NodeJS.Platform, line: 'primary' | 'direct') => dnsCheckOutcome({ siteId: 'solov', verdicts: { primary: 'wrong', direct: 'ok' }, route: { automatic: false, line }, platform }).summary
  return {
    checks: [
      certificateTrustSummaries.outdatedNode, wrongLine('win32', 'primary'), wrongLine('darwin', 'primary'), wrongLine('win32', 'direct'),
      proxySoftwareOutcome({ kind: 'dead', port: 7890 }, 'win32').summary, `如仍有问题，${names.uiPageNames().checkItems.report}`,
    ],
    unfinishedChecks: [dnsCheckOutcome({ siteId: 'solov', verdicts: {}, platform: 'win32' }).summary, proxySoftwareSummaries.timeout],
    openingCodexDesktop: describeCodexDesktopLaunchFailure(),
    others: [
      toolLaunchFailureMessage('Codex CLI', 'spawn failed'),
      describeCodexDesktopLaunchFailure({ waitedSeconds: 120, processSeen: true } as never, '26.924.2738.0'),
      externalClientWingetUnavailableHint, describeConfigurationConflict('Claude Code'), updateHandoffBlockedMessage,
      `请关闭 Claude Code 后再次${names.uiPageNames().switchToOfficial}`, `请再返回点击${names.uiPageNames().installButton}`,
    ],
  }
}

/** 一个界面的所有叫法，要填空的各填一次。 */
function everyWording(names: UiPageNames): string[] {
  const { keys: { replaceExpired, ...keys }, checkItems: { fixedLine, ...checkItems }, resetConfig, connectionStep, codexDesktopLaunchHelp, trayRestartToUpdate, ...plain } = names
  return [
    ...Object.values(plain), ...Object.values(keys), ...Object.values(replaceExpired), ...Object.values(checkItems), fixedLine('线路1'), fixedLine('线路2'),
    resetConfig('Codex', true), resetConfig('Grok CLI', false), codexDesktopLaunchHelp('Codex'), trayRestartToUpdate('1.0.1'), trayRestartToUpdate(''),
    ...(['retry', 'login', 'plan', 'limit', 'topup'] as const).map((remedy) => connectionStep(remedy, '')),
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

/**
 * 只有经典界面才有的页和按钮。1.0 也有首页，但工具、余额、检查都不在那里。光叫“打开”的按钮 1.0 只有
 * 首页对话用不了的工具才有（Grok），所以要写明对应的工具。
 */
const classicPlaces = /首页|检查页|「检查」|工具卡片|个人中心|「运行环境」|(?<!Grok 的)「打开」/

/** 不是星芒里的名字：历史账号官网和 Windows、Mac 自带的。 */
const namesElsewhere = [
  'API 密钥', '编辑', '命令行开发者工具', '系统设置 → 隐私与安全性 → 文件和文件夹', '系统设置 › 隐私与安全性 › 文件和文件夹', '星芒AI管理工具', '终端', '文稿', '桌面', '下载',
  'DNS 服务器分配', 'IP 设置', '手动', '详细信息', 'DNS', '+', '好', 'Codex',
]

/** 电脑系统和别的软件里的名字，写在哪个文件都不是说星芒。 */
const systemNames = [
  '终端', '文稿', '文档', '应用程序', '命令行开发者工具', 'Windows PowerShell', '星芒AI管理工具', '以管理员身份运行', '受控文件夹访问',
  '系统设置 → 隐私与安全性 → 文件和文件夹', '系统设置 › 隐私与安全性 › 文件和文件夹',
]

/**
 * 主进程的话里写了、1.0 里没有、又不用改的名字：[文件, 名字, 理由]。文件里的 `*` 是随便什么字，名字写 '*' 是整个文件都算。
 * 只有两种能写进来：1.0 的客户看不到这一句；或者看得到，说的却不是星芒里的页和按钮。
 */
const notInNewInterface: ReadonlyArray<readonly [files: readonly string[], names: readonly string[] | '*', reason: string]> = [
  // 1.0 的客户看不到
  [['acceleration-contract.ts', 'acceleration-development-backend.ts'], '*', '要有网络加速才说，1.0 没有'],
  [['cli-install-service.ts', 'ipc/handlers/acceleration.ts', 'platform/notifications.ts', 'tray-acceleration.ts'], ['设置 › 网络加速'], '要有网络加速才说，1.0 没有'],
  [['codex-remote-feishu.ts', 'codex-remote-service.ts', 'codex-remote-text.ts'], '*', '经典界面的手机遥控，1.0 开着时不让用'],
  [['canvas-blank-project.ts', 'canvas-node-executors.ts', 'canvas-project-store.ts', 'canvas-run-engine.ts', 'canvas-window.ts'], '*', '经典界面的画布窗口'],
  [['connection-check.ts'], ['个人中心 › 密钥管理', '个人中心', '每个工具的额度上限', '重新写入密钥'], '写在 connectionStep 里，1.0 用它自己的那一句'],
  [['config-save-service.ts'], ['设置 › 备份迁移', '完成与出错通知', '运行时防止休眠'], '只有经典界面首页的“立即修复”会显示，1.0 里只进日志；1.0 也没有这两个开关'],
  [['ipc/handlers/diagnostics.ts'], ['反馈与客服'], '经典界面检查页和反馈页的通道，1.0 不走'],
  [['ipc/handlers/account-billing.ts'], ['我的订单'], '经典界面确认差价后订单过期，1.0 走独立的付款服务'],
  [['ipc/handlers/runtime-logs.ts', 'runtime-log.ts'], ['打开日志文件夹'], '经典界面生成反馈报告时说，1.0 没成时说自己的那句'],
  [['runtime-log.ts'], ['反馈与客服'], '经典界面生成反馈报告时说，1.0 没成时说自己的那句'],
  [['window-presentation.ts'], ['反馈与客服'], '界面崩溃时经典界面弹的框，1.0 有自己的恢复办法'],
  [['git-runtime.ts'], ['安装 Git'], '经典界面首页的运行环境卡片'],
  [['git-runtime-install.ts', 'macos-git-install.ts'], ['安装 Git'], '1.0 装 Git 没成时说自己的那句'],
  [['linux-node-runtime.ts', 'macos-node-runtime.ts'], ['准备 Node.js'], '1.0 只有“检测修复”会在 Mac、Linux 上装 Node.js，没成时不显示这一句'],
  [['diagnostics-override-checks.ts'], ['停用此说明'], '这一项 1.0 有“修复”，说的是自己的那句'],
  [['desktop-notifications.ts'], ['重启并安装'], '1.0 换成自己的那句再发'],
  [['platform/notifications.ts'], ['创作'], '经典界面创作页的通知'],
  [['codex-desktop-service.ts'], ['重开 Codex'], '1.0 打开桌面端时不看这一句'],
  [['codex-plugin-catalog.ts'], ['下载插件目录'], '1.0 的技能页说自己的那句'],
  [['xingmang-ai-skill.ts'], ['运行环境', '重新同步'], '1.0 不看这一句'],
  [['data-transfer-works.ts'], ['仅导出聊天记录和设置'], '经典界面的备份迁移'],
  [['account-key-quota.ts'], ['不限额度'], '1.0 启用密钥没成时说自己的那句'],
  [['new-api-client.ts'], ['反馈与客服'], '1.0 查账号没成时说自己的那句'],
  [['payment-window.ts'], ['我的订单'], '1.0 打不开付款页时说自己的那句'],
  [['realm-account.ts'], ['重新登录该账号'], '1.0 登录过期时说自己的那句'],
  [['official-credential-service.ts'], ['改用当前账号'], '恢复备份时才有，只进日志'],
  [['harness-service.ts', 'cli-verified-versions.ts'], '*', '给模型看的话和给自己人看的记录'],
  [['ipc-channel-policy.ts'], ['App 管理'], '只进日志'],
  [['native-chat/codex/adapter.ts'], ['总是允许'], '权限边界的说明，界面不显示'],
  // 看得到，说的不是星芒里的页和按钮
  [['new-api-client.ts'], ['账号安全'], '说的是网页上的'],
  [['invoice-portal-window.ts'], ['下载发票'], '开票网页上的按钮'],
  [['account-tool-setup-plan.ts'], ['API 密钥'], '历史账号官网上的'],
  [['startup-failure.ts'], ['复制错误信息'], '就是这个框自己的按钮'],
  [['documents-fallback.ts'], ['更换为可写入的位置'], '就是这个框自己的按钮'],
  [['workspace-guard.ts'], ['新建项目文件夹'], '就是这个框自己的按钮'],
  [['workspace-guard.ts'], ['可信'], '工具给文件夹做的记号'],
  [['remote-control/messages.ts'], ['仅允许查看'], '手机遥控页的“仅允许查看，不允许修改文件”，发到手机上说短一点'],
  [['remote-control/messages.ts'], ['确认重试', '同意 3', '拒绝 3', '帮助', '对话 2', '新对话 Claude', '对话 ${other + 1}', '同意 ${id}', '拒绝 ${id}'], '手机上要发的字'],
  [['remote-control/question-desk.ts'], ['1 3'], '手机上要发的字'],
  [['remote-control/messages.ts'], ['获取单聊、群组消息'], '飞书后台的权限'],
  [['certificate-trust-probe.ts', 'diagnostics-proxy-software-check.ts'], ['星芒 AI 网络'], '同一页上的另一项，名字在 diagnostics-network-checks.ts'],
  [['canvas-default-project-folder.ts'], ['星芒画布'], '文件夹的名字'],
  [['diagnostics-storage-checks.ts'], ['隔离区', '恢复区'], '杀毒软件里的'],
  [['diagnostics-storage-checks.ts'], ['C 盘搬家'], '别的软件的功能'],
  [['documents-fallback.ts'], ['文档保护'], '杀毒软件里的'],
  [['external-client-route-service.ts'], ['设置 → 模型'], 'WorkBuddy 里的'],
  [['auto-update-install.ts', 'claude-desktop-msix-installer.ts', 'codex-desktop-service.ts', 'node-runtime.ts', 'update-install-prompt.ts', 'updater.ts', 'windows-elevation.ts'], ['是'], 'Windows 授权窗口上的按钮'],
  [['codex-desktop-service.ts'], ['设置 → 应用 → 已安装的应用', '高级选项', '重置'], 'Windows 设置里的'],
  [['external-client-runtime.ts'], ['已安装的应用', '新内容的保存位置', '新的应用将保存到'], 'Windows 设置里的'],
  [['diagnostics-dns-check.ts'], ['DNS 服务器分配', 'IP 设置', '详细信息', 'DNS', '好'], 'Windows、Mac 网络设置里的'],
  [['diagnostics-network-checks.ts'], ['设置 → 时间和语言 → 日期和时间', '自动设置时间', '系统设置 → 通用 → 日期与时间', '自动设置时间和日期', '日期和时间', '自动设置日期和时间'], '系统的时间设置里的'],
  [['linux-deb-update.ts'], ['软件安装'], 'Linux 自带的安装程序'],
  [['macos-command-line-tools.ts'], ['同意'], 'Xcode 弹窗上的按钮'],
  [['bootstrap/ui-domains/agents.ts'], ['照旧打开'], '「确认使用的账号」那个系统弹框自己的按钮'],
  [['macos-desktop-app-installer.ts'], ['App 管理'], 'Mac 系统设置里的'],
]

/** 跟真的启动一样，先定界面再载入，把说的话取出来。 */
async function startAs<T>(ui: PackageUi, say: () => Promise<T>): Promise<T> {
  vi.resetModules()
  const names = await import('./ui-page-names')
  names.setPageNamesUi(ui)
  return say()
}

function fileMatches(pattern: string, file: string): boolean {
  return new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.\\/]/g, '\\$&')).join('.*')}$`).test(file)
}

afterEach(() => setPageNamesUi('classic'))

it('points to the command-line Codex card when the desktop app cannot open', () => {
  setPageNamesUi('1.0')
  expect(uiPageNames().useCodexCli).toContain('「命令行」的 Codex')
  expect(uiPageNames().codexDesktopLaunchHelp('Codex')).toContain('「命令行」的 Codex')
})

describe('update actions in the new interface', () => {
  it.each(['win32', 'darwin'] as const)('explains that installing on quit reopens the app on %s', (platform) => {
    setPageNamesUi('1.0')
    const prompt = quitInstallPrompt('1.0.1', null, platform)
    expect(prompt.buttons).toEqual(['重启更新', '退出，下次再安装'])
    expect(prompt.detail).toContain('星芒将先关闭，安装完成后自动打开')
    expect(prompt.detail.includes('钥匙串')).toBe(platform === 'darwin')
  })

  it('keeps the safe choice first in the automatic update prompt', () => {
    setPageNamesUi('1.0')
    expect(buildInstallPrompt('1.0.1', 'win32', { unattended: false }).buttons).toEqual(['稍后再说', '重启更新'])
  })

  it('uses the same restart action in the tray without promising that the system installer restarts the app', () => {
    setPageNamesUi('1.0')
    const actions = { onOpen: vi.fn(), onNavigate: vi.fn(), onLaunchTool: vi.fn(), onQuit: vi.fn(), onInstallUpdate: vi.fn() }
    const labels = (update: TrayUpdateEntry) => buildApplicationTrayMenu({ installedTools: [], update }, actions, vi.fn()).map(item => item.label)
    expect(labels({ kind: 'downloaded', version: '1.0.1' })).toContain('重启更新到 1.0.1')
    expect(labels({ kind: 'downloaded', version: null })).toContain('重启更新')
    expect(labels({ kind: 'downloaded', version: '1.0.1', systemInstaller: true })).toContain('安装新版本 1.0.1')
    expect(labels({ kind: 'downloaded', version: '1.0.0', rollback: true })).toContain('重启并回退至 1.0.0 版')
    const linux = quitInstallPrompt('1.0.1', 'system-installer', 'linux')
    expect(linux.buttons[0]).toBe('关闭并安装')
    expect(linux.detail).toContain('请从应用菜单重新打开星芒')
  })

  it('names the real restart button in a manual download notification', () => {
    setPageNamesUi('1.0')
    const notice = updateDesktopNotification({
      phase: 'downloaded', currentVersion: '1.0.0', availableVersion: '1.0.1', releaseName: null,
      releaseNotesText: null, checkedAt: null, progress: null, error: null, development: false,
    })
    expect(notice?.body).toContain('「设置 › 版本更新」重启更新')
  })
})

it('points exhausted keys to the 1.0 allowance editor only in the new interface', () => {
  setPageNamesUi('1.0')
  for (const text of [uiPageNames().keys.raiseLimit, uiPageNames().keys.raiseToolLimit]) {
    expect(text).toContain('设置 › API Key')
    expect(text).toContain('改额度')
  }
  setPageNamesUi('classic')
  expect(uiPageNames().keys.raiseToolLimit).toContain('每个工具的额度上限')
})

describe('page names in what the main process says', () => {
  it('points payment history recovery to the orders page of the active interface', async () => {
    async function reviewMessage() {
      const { rejectUnreviewedHistory } = await import('./adapters/billing-scope')
      try { return rejectUnreviewedHistory('review') } catch (error) {
        if (!(error instanceof Error)) throw error
        return error.message
      }
    }
    expect(await startAs('classic', reviewMessage)).toContain('「我的订单」')
    const message = await startAs('1.0', reviewMessage)
    expect(message).toContain('「订单发票」')
    expect(message).not.toContain('我的订单')
  })

  it('sends a customer of the new interface only to pages and buttons it really has', async () => {
    const said = await sentences('1.0')
    expect(said.filter((sentence) => settingsPagesIn(sentence).length > 0)).toHaveLength(said.length - 1)
    expect(missingFromNewInterface(said)).toEqual([])
  })

  it('sends a customer of the new interface to no page only the classic one has', async () => {
    const said = [...await otherSentences('1.0'), ...await keySentences('1.0')]
    expect(said.filter((sentence) => classicPlaces.test(sentence))).toEqual([])
    // 这一页不会拿密钥试连，话里不能让人以为会。
    expect(said.filter((sentence) => sentence.includes('自检未完成'))).toEqual([expect.stringContaining('检查网络和配置')])
    // 先去系统设置放行，再回来打开。
    const [denied] = said.filter((sentence) => sentence.startsWith('Mac 未允许星芒访问'))
    expect(denied).toMatch(/请打开「系统设置 .+然后再次打开这个工具。$/)
    expect(missingFromNewInterface(said, namesElsewhere)).toEqual([])
    // 文件夹没了，要说清去哪里换一个，跟 Linux 上一样。
    expect(said.filter((sentence) => sentence.includes('如文件夹已不存在'))).toEqual([expect.stringMatching(/如文件夹已不存在，请返回星芒，在「设置 › 对话偏好」中更改「工作文件夹」。$/)])
  })

  it('gives the new interface only names it really has', () => {
    setPageNamesUi('1.0')
    expect(missingFromNewInterface(everyWording(uiPageNames()), namesElsewhere)).toEqual([])
  })

  it('names what the customer sees next to the message when a check, a tool or an update fails', async () => {
    const { checks, unfinishedChecks, openingCodexDesktop, others } = await troubleSentences('1.0')
    const said = [...checks, ...unfinishedChecks, openingCodexDesktop, ...others]
    expect(missingFromNewInterface(said, namesElsewhere)).toEqual([])
    // 这几个名字 1.0 别处有，只是不在客户看到这句话的地方，对名字查不出来。
    for (const sentence of unfinishedChecks) expect(sentence).toMatch(/请稍后点击「重新检测」。?$/)
    expect(openingCodexDesktop).toContain('请关闭所有 Codex 窗口后点击「打开原版」')
    // 太长或者带技术词，工具页就换成笼统的一句，等于没说。
    for (const sentence of [openingCodexDesktop, ...others]) expect(customerSentence(sentence, '没有显示原话')).toBe(sentence)
    // 画布上那颗按钮叫“查询结果”，图片页上叫“重新保存”，所以这一句不说按钮名。
    const { outputMessages } = await import('./canvas-projects/canvas-turns')
    expect(spokenNames(outputMessages.unsaved)).toEqual([])
  })

  it('passes on the next step when a key or a config stops the automatic setup', async () => {
    const { describeToolSetupFailure, messages } = await setupStops('1.0')
    expect(messages[0]).toContain('「设置 › API Key」')
    for (const message of messages) expect(describeToolSetupFailure(message, 'codex')).toEqual({ reason: message, action: 'retry' })
  })

  it('names the button that really asks about replacing an expired key, tool by tool', async () => {
    const { describeToolSetupFailure, expired } = await setupStops('1.0')
    // Codex、Claude Code 的“在星芒里用”是去首页对话，不会问；Grok 和 Codex 桌面端没有“在终端中打开”。
    const buttons = Object.fromEntries(activeProviderIds.map((provider) => {
      const { reason, action } = describeToolSetupFailure(`同步失败：${expired}`, provider)
      expect(action).toBe('confirm-key')
      return [provider, spokenNames(reason).map(({ name, iconOnly }) => iconOnly ? `…（${name}）` : name)]
    }))
    expect(buttons).toEqual({
      claude: ['AI 智能体', '…（管理）', '在终端中打开'],
      codex: ['AI 智能体', '…（管理）', '在终端中打开', '打开原版'],
      grok: ['AI 智能体', '打开'],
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

  it('puts no name in what a customer reads that the new interface lacks, except the ones explained above', () => {
    // 网络加速哪天在 1.0 里重新开了，上面说“要有网络加速才说”的都要换成它在 1.0 里的叫法。
    for (const platform of ['win32', 'darwin', 'linux'] as const) expect(platformCapabilitiesFor(platform).acceleration).toBe(false)
    const used = new Set<string>()
    const problems = readQuotedNames().filter((spoken) => {
      if (isInNewInterface(spoken, newInterface) || systemNames.includes(spoken.name)) return false
      const row = notInNewInterface.findIndex(([files, names]) => files.some((file) => fileMatches(file, spoken.file)) && (names === '*' || names.includes(spoken.name)))
      if (row < 0) return true
      const [files, names] = notInNewInterface[row]!
      for (const file of files) if (fileMatches(file, spoken.file)) used.add(`${row} ${file}`)
      if (names !== '*') used.add(`${row} ${spoken.name}`)
      return false
    }).map(({ file, line, name, sentence }) => [
      newInterface.onIcon.has(name)
        ? `electron/${file}:${line} 写了「${name}」，1.0 里它是只画着图标的按钮，这几个字要把鼠标停上去才有。`
        : `electron/${file}:${line} 写了「${name}」，1.0 里没有叫这个名字的页或按钮。`,
      `  整句：${sentence}`,
      `  1.0 的客户会看到这一句：换成 1.0 里真有的名字${newInterface.onIcon.has(name) ? `，只画着“…”的按钮写成「…」（${name}）` : ''}。经典界面也说这一句的，两边的叫法都写进 ui-page-names.ts，这里从 uiPageNames() 取。`,
      `  看不到，或者说的不是星芒里的页和按钮：在 ui-page-names.test.ts 的 notInNewInterface 里加一行 [['${file}'], ['${name}'], '理由']。`,
    ].join('\n'))
    if (problems.length > 0) expect.fail(`\n${problems.join('\n\n')}`)
    const unused = notInNewInterface.flatMap(([files, names, reason], row) => [...files, ...(names === '*' ? [] : names)].filter((entry) => !used.has(`${row} ${entry}`)).map((entry) => `  ${entry}（${reason}）`))
    if (unused.length > 0) expect.fail(`\nui-page-names.test.ts 的 notInNewInterface 里，这几个用不上了：话改了、删了，或者 1.0 里已经有这个名字。请从那一行里去掉。\n${unused.join('\n')}`)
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
      ['bootstrap/ui-domains/skills-model.ts', '首页对话里用不到，打开原版时能用', '只有 1.0 的技能插件页显示，说的就是 1.0 的首页对话'],
      ['bootstrap/ui-domains/access.ts', '首页对话（', '只有 1.0 的 API Key 页显示，1.0 的首页就是用来对话的'],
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

// “密钥”“安装”“重试”“卸载”这些字 1.0 到处都有，上面对名字查不出叫错了哪颗按钮，所以这几句照原样写死。
describe('sentences that name a button by an everyday word', () => {
  it('sends a customer who pasted a masked key to where the whole one can be copied', async () => {
    const say = async () => (await import('./pasted-api-key')).maskedApiKeyMessage
    expect(await startAs('classic', say)).toBe('这是打码后的密钥，请到「密钥」页点复制按钮，复制完整的那串')
    const said = await startAs('1.0', say)
    expect(said).toBe('这是打码后的密钥，请在「设置 › API Key」中点击该密钥的「…」（更多），再点击「复制」')
    expect(missingFromNewInterface([said])).toEqual([])
  })

  it('names the button a failed install really shows, which is a retry in the new interface', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'xingmang-page-names-'))
    try {
      mkdirSync(path.join(home, '.grok', 'bin'), { recursive: true })
      writeFileSync(path.join(home, '.grok', 'bin', 'grok'), 'hand-made')
      const say = async () => {
        const { assertDarwinGrokCanonicalLinkReplaceable } = await import('./macos-grok')
        const { runLinuxGrokPostInstallTransaction } = await import('./linux-grok')
        const desktop = await import('./macos-desktop-install-failure')
        const messageOf = (error: unknown) => error instanceof Error ? error.message : ''
        let grokOnMac = ''
        try { assertDarwinGrokCanonicalLinkReplaceable(home) } catch (error) { grokOnMac = messageOf(error) }
        return {
          grokOnMac,
          grokOnLinux: await runLinuxGrokPostInstallTransaction({ homeDirectory: home } as never).then(() => '', messageOf),
          download: desktop.macosDesktopDownloadFailedMessage('OpenCode'),
          notOfficial: desktop.macosDesktopNotOfficialMessage,
          nameTaken: desktop.macosDesktopNameTakenMessage('OpenCode'),
          oldChatgpt: desktop.macosLegacyChatgptMessage,
          install: desktop.macosDesktopInstallFailedMessage('Codex 桌面端'),
        }
      }
      const foreignGrok = '本机已存在一份并非由星芒安装的 Grok CLI。为避免损坏该程序，已停止安装。请先按原安装方式将其卸载，再返回点击'
      const classic = {
        grokOnMac: `${foreignGrok}「使用星芒安装」。`,
        grokOnLinux: `${foreignGrok}「安装」。`,
        download: 'OpenCode 下载失败，请检查网络后再次点击「安装」。',
        notOfficial: '下载的安装包不是官方原版，已删除，未安装。请稍后再次点击「安装」。',
        nameTaken: '「应用程序」中已有一个 OpenCode，但并非官方原版。请先将其移到废纸篓，再点击「安装」。',
        oldChatgpt: '「应用程序」中的 ChatGPT 是旧版聊天程序。新版 ChatGPT 即 Codex 桌面端，二者同名，请先将旧版移到废纸篓，再点击「安装」。',
        install: 'Codex 桌面端安装失败，请再次点击「安装」。',
      }
      expect(await startAs('classic', say)).toEqual(classic)
      const said = await startAs('1.0', say)
      expect(said).toEqual({
        grokOnMac: `${foreignGrok}「重试」。`,
        grokOnLinux: `${foreignGrok}「重试」。`,
        download: 'OpenCode 下载失败，请检查网络后点击「重试」。',
        notOfficial: '下载的安装包不是官方原版，已删除，未安装。请稍后点击「重试」。',
        nameTaken: '「应用程序」中已有一个 OpenCode，但并非官方原版。请先将其移到废纸篓，再点击「重试」。',
        oldChatgpt: '「应用程序」中的 ChatGPT 是旧版聊天程序。新版 ChatGPT 即 Codex 桌面端，二者同名，请先将旧版移到废纸篓，再点击「重试」。',
        install: 'Codex 桌面端安装失败，请点击「重试」。',
      })
      // 太长或者带技术词，那张卡就换成笼统的一句。
      for (const sentence of Object.values(said)) expect(customerSentence(sentence, '没有显示原话')).toBe(sentence)
      // 那张卡、首页那一条、卡片点开以后，没装成时都是这一颗。
      expect(readAll('xingmang/panels/host/pages/agents-view.ts')).toContain("retryLabel: '重试'")
      expect(readAll('xingmang/panels/pages/first-run/install-copy.ts')).toContain("{ id: 'install', label: '重试' }")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('sends a customer whose update is refused to support, as the new interface has no download page', async () => {
    const say = async () => {
      const verdict = (await import('./update-package-signature')).verifyUpdateEntrySignature('1.0.1', {}, 'xm', [])
      return verdict.ok ? '' : verdict.message
    }
    expect(await startAs('classic', say)).toBe('当前版本未配置更新包签名公钥，已阻止安装，请前往官网下载新版安装包。')
    expect(await startAs('1.0', say)).toBe('当前版本未配置更新包签名公钥，已阻止安装，请联系客服获取新版本安装包。')
  })
})
