import { describe, expect, it } from 'vitest'
import { antigravityCloseFirstNotice, antigravityInstallNotice, antigravityJobKey, antigravityProgressLabel, antigravityWorkspaceGoneNotice, openAntigravityCliIn, presentAntigravity, type AntigravityCliOpenSteps } from './antigravity'
import { jobToolName } from './tool-jobs'

const status = { supported: true, cliInstalled: true, desktopInstalled: false, configured: true }

describe('renderer-v2 Antigravity cards', () => {
  it('shows no cards before the first check comes back or on a computer that cannot run Antigravity', () => {
    expect(presentAntigravity(null)).toEqual([])
    expect(presentAntigravity({ ...status, supported: false })).toEqual([])
  })

  it('gives the command line and the desktop app one card each, each with its own installed flag', () => {
    const cards = presentAntigravity(status)
    expect(cards.map((card) => [card.id, card.target, card.installed, card.configured])).toEqual([
      ['antigravityCli', 'cli', true, true],
      ['antigravity', 'desktop', false, true],
    ])
  })

  it('marks both cards as on the official account together, since they read one set of settings', () => {
    expect(presentAntigravity(status).map((card) => card.official)).toEqual([false, false])
    expect(presentAntigravity({ ...status, configured: false, official: true }).map((card) => [card.id, card.official, card.configured])).toEqual([
      ['antigravityCli', true, false],
      ['antigravity', true, false],
    ])
  })

  it('keys each job by its card so progress lands on the card that was clicked', () => {
    expect(antigravityJobKey('cli')).toBe('antigravityCli')
    expect(antigravityJobKey('desktop')).toBe('antigravity')
    expect(jobToolName('antigravityCli')).toBe('Antigravity 命令行')
    expect(jobToolName('antigravity')).toBe('Antigravity')
  })

  it('reuses the command-line install wording and only adds the settings step', () => {
    expect(antigravityProgressLabel({ phase: 'downloading' })).toBe('正在下载，首次下载可能需要几分钟，请勿关闭窗口…')
    expect(antigravityProgressLabel({ phase: 'verifying' })).toBe('正在校验下载文件的完整性…')
    expect(antigravityProgressLabel({ phase: 'installing' })).toBe('正在装到电脑上…')
    expect(antigravityProgressLabel({ phase: 'configuring' })).toBe('正在写入当前账号的连接设置…')
  })

  it('says it is queued behind another install, then goes back to the first-step wording once its turn comes', () => {
    expect(antigravityProgressLabel({ phase: 'queued' })).toBe('排队中，前一项安装完成后自动开始')
    expect(antigravityProgressLabel({ phase: 'preparing' })).toBe('正在确认安装版本…')
  })

  it('shows a terminal PATH failure separately from account setup and allows opening by path', () => {
    for (const configureError of [undefined, '设置失败']) {
      const notice = antigravityInstallNotice('cli', { terminalPathFailed: true, configureError, status })
      expect(notice.tone).toBe('warn')
      expect(notice.text).toContain(configureError ?? '已关联当前账号')
      expect(notice.text).toContain('%LOCALAPPDATA%')
      expect(notice.text).toContain('打开')
    }
  })

  it('says the program is installed even when the settings could not be written, and why', () => {
    expect(antigravityInstallNotice('cli', {})).toEqual({ text: 'Antigravity 命令行已安装，连接状态尚未确认，请重新检测。', tone: 'warn' })
    expect(antigravityInstallNotice('desktop', { status: { configured: false, external: true } }).text).toContain('保留外部配置')
    expect(antigravityInstallNotice('desktop', { status: { configured: false, incomplete: true } }).tone).toBe('warn')
    expect(antigravityInstallNotice('desktop', { configureError: '服务暂时不可用，请稍后重试' }))
      .toEqual({ text: 'Antigravity 已安装。服务暂时不可用，请稍后重试', tone: 'warn' })
  })

  it('never puts a raw command line or an English failure on screen, and keeps a Chinese reason without the user name or a key', () => {
    // 12-04 yoyo 真机：PowerShell 被时限掐断，提示里贴了整条命令。
    const command = 'Command failed: C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -NonInteractive -Command $ErrorActionPreference = "Stop" if (-not (Test-Path -LiteralPath \'HKCU:\\Environment\'))'
    const unwritten = { text: 'Antigravity 已安装，但当前账号的连接设置未能写入。点击「打开」时将重新写入；如仍失败，请在「反馈与客服」页将报告发送给客服。', tone: 'warn' }
    expect(antigravityInstallNotice('desktop', { configureError: command })).toEqual(unwritten)
    expect(antigravityInstallNotice('desktop', { configureError: "EACCES: permission denied, open '/Users/yoyo/.xingmang/antigravity.env'" })).toEqual(unwritten)
    expect(antigravityInstallNotice('cli', { configureError: command }).text).toBe(unwritten.text.replace('Antigravity 已安装', 'Antigravity 命令行已安装'))
    const chinese = antigravityInstallNotice('desktop', { configureError: '无法写入 C:\\Users\\张 三\\.xingmang\\设置，密钥 sk-0123456789abcdefABCDEF 未保存' })
    expect(chinese.tone).toBe('warn')
    expect(chinese.text.startsWith('Antigravity 已安装。无法写入 本机路径')).toBe(true)
    expect(chinese.text).not.toMatch(/张|sk-0123456789abcdefABCDEF/)
  })

  it('tells someone on their own Google account to sign in after opening instead of claiming the current account', () => {
    const official = { ...status, desktopInstalled: true, configured: false, official: true as const }
    const unconfirmed = antigravityInstallNotice('desktop', { status: { ...official, desktopInstalled: false } })
    expect(unconfirmed.tone).toBe('warn')
    expect(unconfirmed.text).toContain('重新检测')
    expect(unconfirmed.text).not.toContain('已安装')
    expect(antigravityInstallNotice('desktop', { status: official })).toEqual({ text: 'Antigravity 已安装，打开后请使用您自己的 Google 账号登录', tone: 'ok' })
    expect(antigravityInstallNotice('cli', { status: official })).toEqual({ text: 'Antigravity 命令行已安装，打开后请使用您自己的 Google 账号登录', tone: 'ok' })
    expect(antigravityInstallNotice('cli', { status })).toEqual({ text: 'Antigravity 命令行已安装，并已关联当前账号', tone: 'ok' })
  })

  it('never names an environment variable, a site or a key in what it shows', () => {
    const shown = [antigravityCloseFirstNotice, antigravityWorkspaceGoneNotice, ...(['downloading', 'verifying', 'installing', 'configuring'] as const).map((phase) => antigravityProgressLabel({ phase })),
      antigravityInstallNotice('cli', {}).text, antigravityInstallNotice('desktop', { status: { official: true } }).text,
      antigravityInstallNotice('desktop', { configureError: 'Command failed: powershell.exe' }).text]
    for (const text of shown) expect(text).not.toMatch(/环境变量|AGY_|solov|Key|密钥/)
  })
})

// 记住的项目文件夹被删掉、改了名，主进程打开前报的那一句（antigravity-service.ts 的 openCli）。
const gone = new Error('项目文件夹不存在，请重新选择')

function recordingSteps(options: { missing?: readonly string[]; choice?: string | null; current?: () => boolean } = {}) {
  const events: string[] = []
  const steps: AntigravityCliOpenSteps = {
    async choose() { events.push('choose'); return options.choice === undefined ? 'C:\\Selected Project' : options.choice },
    async open(workspace) {
      events.push(`open ${workspace}`)
      if (options.missing?.includes(workspace)) throw gone
      return true
    },
    current: options.current ?? (() => true),
    missing() { events.push('missing') },
    chosen(workspace) { events.push(`chosen ${workspace}`) },
  }
  return { events, steps }
}

describe('renderer-v2 Antigravity command line folder', () => {
  it('opens straight in the remembered folder without asking', async () => {
    const { events, steps } = recordingSteps()
    await expect(openAntigravityCliIn('C:\\work\\app', steps)).resolves.toBe(true)
    expect(events).toEqual(['open C:\\work\\app'])
  })

  it('asks for a folder when none is remembered or another one was asked for', async () => {
    const { events, steps } = recordingSteps()
    await expect(openAntigravityCliIn(undefined, steps)).resolves.toBe(true)
    expect(events).toEqual(['choose', 'chosen C:\\Selected Project', 'open C:\\Selected Project'])
  })

  it('says the remembered folder is gone and opens in the one picked instead of failing', async () => {
    const { events, steps } = recordingSteps({ missing: ['C:\\work\\deleted'] })
    await expect(openAntigravityCliIn('C:\\work\\deleted', steps)).resolves.toBe(true)
    expect(events).toEqual(['open C:\\work\\deleted', 'missing', 'choose', 'chosen C:\\Selected Project', 'open C:\\Selected Project'])
  })

  it('also recognises the older wording for a missing folder', async () => {
    const { events, steps } = recordingSteps()
    steps.open = async (workspace) => {
      events.push(`open ${workspace}`)
      if (workspace === 'C:\\old') throw new Error('工作目录不存在，请重新选择')
      return true
    }
    await expect(openAntigravityCliIn('C:\\old', steps)).resolves.toBe(true)
    expect(events).toContain('missing')
  })

  it('stops quietly when the picker is closed after the remembered folder turned out to be gone', async () => {
    const { events, steps } = recordingSteps({ missing: ['C:\\work\\deleted'], choice: null })
    await expect(openAntigravityCliIn('C:\\work\\deleted', steps)).resolves.toBe(false)
    expect(events).toEqual(['open C:\\work\\deleted', 'missing', 'choose'])
  })

  it('passes any other failure through to the error dialog', async () => {
    const { events, steps } = recordingSteps()
    const refused = new Error('已安装的 Antigravity 命令行不是 Google 官方签名版本，星芒不会打开它')
    steps.open = async (workspace) => { events.push(`open ${workspace}`); throw refused }
    await expect(openAntigravityCliIn('C:\\work\\app', steps)).rejects.toBe(refused)
    expect(events).toEqual(['open C:\\work\\app'])
  })

  it('does not pop up a picker for a click that no longer counts', async () => {
    const { events, steps } = recordingSteps({ missing: ['C:\\work\\deleted'], current: () => false })
    await expect(openAntigravityCliIn('C:\\work\\deleted', steps)).rejects.toBe(gone)
    expect(events).toEqual(['open C:\\work\\deleted'])
  })

  it('does not open in the picked folder once the account changed while the picker was up', async () => {
    let live = true
    const { events, steps } = recordingSteps({ current: () => live })
    steps.choose = async () => { events.push('choose'); live = false; return 'C:\\Selected Project' }
    await expect(openAntigravityCliIn(undefined, steps)).resolves.toBe(false)
    expect(events).toEqual(['choose'])
  })
})
