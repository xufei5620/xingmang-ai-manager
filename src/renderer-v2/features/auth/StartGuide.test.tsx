import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { configWriteBlockerMessage } from '../../../../electron/config-write-blocker'
import { toolCertificateMessages } from '../../../../electron/network-failure'
import { StartGuide, defaultGuideRoute, guideCanSkipConnect, isGuideToolRoute, resolveGuideInstallPhases, resolveGuideReadiness, guideFailureExits, guideInstallFailure, guideInstallExits, guideStepFailure, guideSupportAction, guideToolStatus, type GuideToolState, type StartGuideProps } from './StartGuide'

const resumeKey = 'fixture-scope'

/**
 * ready 步是引导里唯一的内部状态，没有 DOM 就只能靠恢复进度进去：把一份
 * 「上次停在 ready」的记录塞进 localStorage，组件挂载时就直接渲染完成步。
 * 副作用（重新检测）在 renderToStaticMarkup 下不会跑。
 */
function stubResumedGuide(route: string, step: string) {
  const stored = JSON.stringify({ version: 1, owner: resumeKey, route, step })
  vi.stubGlobal('window', { localStorage: { getItem: () => stored, setItem: () => undefined, removeItem: () => undefined } })
}

function guideTool(overrides: Partial<GuideToolState> = {}): GuideToolState {
  return { id: 'claude', installed: true, configured: true, source: 'account', runtimeReady: true, ...overrides }
}

function render(tools: GuideToolState[], overrides: Partial<StartGuideProps> = {}): string {
  const async = async () => undefined
  const props: StartGuideProps = {
    platform: 'win', tools, signedIn: true, resumeKey,
    onDetect: async, onInstall: async, onConfigure: async, onLogin: () => undefined,
    onLaunch: async, onComplete: () => undefined,
    ...overrides,
  }
  return renderToStaticMarkup(<StartGuide {...props} />)
}

it('cannot skip the guide connection step when a native policy blocks the configured account', () => {
  const tool: GuideToolState = { id: 'grok', installed: true, configured: true, source: 'account', runtimeNotNeeded: true, configurationConflict: '请检查名单' }
  expect(resolveGuideReadiness('grok', tool, true)).toEqual({ prepared: true, connected: false })
  expect(guideCanSkipConnect('grok', tool, true)).toBe(false)
})

describe('renderer-v2 start guide first run', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('shows the actual background download in prepare and makes cancellation and help accessible', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool({ installed: false, configured: false })], {
      toolBusy: () => true,
      toolProgress: () => ({ label: '正在下载', percent: 48 }),
      installJob: () => ({ cancellable: true, cancelling: false }),
      onCancelInstall: async () => ({ cancelled: true, reason: null }),
      onHelp: () => undefined,
    })
    expect(markup).toContain('data-testid="guide-install-stepper"')
    expect(markup).toContain('data-testid="guide-install-cancel"')
    expect(markup).toContain('取消安装')
    expect(markup).toMatch(/data-testid="guide-tool-status"[^>]*>安装中</)
    expect(markup).not.toContain('>未安装<')
    expect(markup).toContain('48%')
  })

  it('shows a pending cancellation and never counts an unrelated busy tool as this download', () => {
    stubResumedGuide('claude', 'prepare')
    const tool = guideTool({ installed: false, configured: false })
    const pending = render([tool], {
      installJob: () => ({ cancellable: true, cancelling: true }),
      onCancelInstall: async () => ({ cancelled: true, reason: null }),
    })
    expect(pending).toContain('正在停止')
    const unrelated = render([tool], { toolBusy: () => true, installJob: () => undefined })
    expect(unrelated).not.toContain('data-testid="guide-install-cancel"')
    expect(unrelated).not.toContain('data-testid="guide-install-stepper"')
  })

  it('describes Windows ChatGPT naming and login without claiming an unconfigured app is ready', () => {
    stubResumedGuide('codexDesktop', 'connect')
    const markup = render([guideTool({ id: 'codexDesktop', source: 'none', configured: false })])
    expect(markup).toContain('开始菜单')
    expect(markup).toContain('ChatGPT')
    expect(markup).toContain('原厂登录页')
    expect(markup).not.toContain('可直接使用')
  })

  it('does not confirm an unknown Claude login or tell a Claude user to sign in to ChatGPT', () => {
    stubResumedGuide('claude', 'connect')
    const uncertain = guideTool({ source: 'official', officialLoginUnknown: true })
    expect(resolveGuideReadiness('claude', uncertain, true).connected).toBe(false)
    const unknown = render([uncertain])
    expect(unknown).toContain('登录状态未确认')
    expect(unknown).not.toMatch(/已用 Claude 账号连好|尚未在 Claude Code 中登录/)
    const absent = render([guideTool({ source: 'official', officialLoginRequired: true })])
    expect(absent).toContain('使用 Claude 账号登录')
    expect(absent).not.toContain('ChatGPT 账号登录')
  })

  // D46（新手流程 N5）：「新开一个终端，敲这一条」新手看了会以为还要自己开终端，点「打开」星芒就替他敲了。
  it('hands over only the prompt to paste on the last step, not the terminal command', () => {
    stubResumedGuide('claude', 'ready')
    const markup = render([guideTool()])
    expect(markup).toContain('data-guide-step="ready"')
    expect(markup).toContain('data-testid="guide-first-run"')
    expect(markup).toContain('data-testid="guide-first-run-copy-prompt"')
    expect(markup).toContain('Claude Code 启动后，粘贴以下内容，体验它的功能：')
    expect(markup).not.toContain('data-testid="guide-first-run-command"')
    expect(markup).not.toContain('data-testid="guide-first-run-copy-command"')
    expect(markup).not.toContain('复制命令')
    expect(markup).not.toContain('新开一个终端')
  })

  // 状态在最后一步变了（Key 没了、工具被卸了）时收尾文案会改口，那时给一条敲下去
  // 必然报错的命令只会让用户更糊涂。
  it('holds the command back when the tool is no longer ready', () => {
    stubResumedGuide('claude', 'ready')
    const markup = render([guideTool({ configured: false, source: 'none' })])
    expect(markup).toContain('data-guide-step="ready"')
    expect(markup).not.toContain('data-testid="guide-first-run"')
  })

  it('says nothing about a terminal for the chat route, which has none', () => {
    stubResumedGuide('chat', 'ready')
    const markup = render([guideTool()])
    expect(markup).toContain('data-guide-step="ready"')
    expect(markup).not.toContain('data-testid="guide-first-run"')
  })

  // D45（新手流程 N4）：新建的项目文件夹是空的，问「介绍一下这个项目」只会换来「这里什么都没有」。
  it('asks the tool to build something when it is about to open a folder the app has just made', () => {
    stubResumedGuide('claude', 'ready')
    const fresh = render([guideTool({ freshFolder: true })])
    expect(fresh).toContain('帮我在这个文件夹里做一个能在浏览器里打开的待办清单小网页，做好后告诉我怎么打开它。')
    expect(fresh).toContain('data-fresh-folder="true"')
    expect(fresh).not.toContain('用中文介绍一下这个项目是做什么的')

    const ownFolder = render([guideTool()])
    expect(ownFolder).toContain('用中文介绍一下这个项目是做什么的，再指出最值得先读的三个文件。')
    expect(ownFolder).not.toContain('data-fresh-folder')
    expect(ownFolder).not.toContain('待办清单小网页')
  })

  it('gives Codex CLI and Grok CLI their own sentence for a fresh folder', () => {
    stubResumedGuide('codex', 'ready')
    expect(render([guideTool({ id: 'codex', freshFolder: true })])).toContain('在这个文件夹里写一个能在浏览器里打开的小计算器网页，写完用一句话告诉我怎么打开。')
    stubResumedGuide('grok', 'ready')
    expect(render([guideTool({ id: 'grok', freshFolder: true })])).toContain('在这个文件夹里写一个能在浏览器里打开的番茄钟小网页，写完告诉我怎么打开。')
  })

  // D46（新手流程 N2）：「打开」跟首页同一套，不再先问选哪个文件夹；想自己挑的点「选择其他文件夹…」。
  it('drops the folder explanation and offers another folder only when opening does not ask', () => {
    stubResumedGuide('claude', 'ready')
    for (const opensIn of ['newFolder', 'lastFolder'] as const) {
      const markup = render([guideTool({ opensIn })])
      expect(markup).not.toContain('data-testid="guide-folder-hint"')
      expect(markup).not.toContain('不知道选哪个')
      expect(markup).not.toContain('data-testid="guide-open-tool-new-folder"')
      expect(markup).toMatch(/class="[^"]*xm-btn-secondary[^"]*"[^>]*data-testid="guide-open-tool-choose-folder"[^>]*>.*选择其他文件夹…/)
    }
    // 记录还没读到：「打开」本来就弹选择窗口，旁边不再多一颗一样的。
    expect(render([guideTool()])).not.toContain('data-testid="guide-open-tool-choose-folder"')
  })

  // D46（新手流程 N5）：「打开」「进入首页」放在底栏，跟「上一步」排在一起，内容再长也不用往下翻。
  it('keeps open and home in the footer next to the back button on the last step', () => {
    stubResumedGuide('claude', 'ready')
    const markup = render([guideTool({ opensIn: 'newFolder' })])
    const footer = markup.slice(markup.indexOf('<footer'))
    const body = markup.slice(0, markup.indexOf('<footer'))
    for (const id of ['guide-back', 'guide-home', 'guide-open-tool']) expect(footer).toContain(`data-testid="${id}"`)
    expect(body).not.toContain('data-testid="guide-open-tool"')
    expect(body).not.toContain('data-testid="guide-home"')
    expect(footer.indexOf('data-testid="guide-back"')).toBeLessThan(footer.indexOf('data-testid="guide-home"'))
    expect(footer.indexOf('data-testid="guide-home"')).toBeLessThan(footer.indexOf('data-testid="guide-open-tool"'))
    expect(footer).toMatch(/class="[^"]*xm-btn-primary[^"]*"[^>]*data-testid="guide-open-tool"/)
    stubResumedGuide('chat', 'ready')
    expect(render([guideTool()]).split('<footer')[1]).toContain('data-testid="guide-chat"')
    stubResumedGuide('claude', 'connect')
    const connect = render([guideTool()]).split('<footer')[1]
    expect(connect).not.toContain('data-testid="guide-open-tool"')
    expect(connect).not.toContain('data-testid="guide-home"')
  })

  // 客服远程装好的客户走完引导也不知道要充值、去哪充（2026-09-29 yoyo 反馈）。
  it('points a new customer to top-up on the last step when the tool spends the current account', () => {
    stubResumedGuide('claude', 'ready')
    const markup = render([guideTool()], { onFailureAction: () => undefined })
    expect(markup).toContain('data-testid="guide-recharge"')
    expect(markup).toContain('data-testid="guide-recharge-button"')
    expect(markup).toContain('前往充值')
    // v4 只留一颗「前往充值」，不再在旁边写一段怎么充值的说明。
    expect(markup).not.toContain('左下角余额旁边的「充值」')
    stubResumedGuide('chat', 'ready')
    expect(render([guideTool()], { onFailureAction: () => undefined })).toContain('data-testid="guide-recharge"')
  })

  it('does not send people to top up when the tool spends someone else\'s quota or the host has no way there', () => {
    stubResumedGuide('claude', 'ready')
    expect(render([guideTool({ source: 'official' })], { onFailureAction: () => undefined })).not.toContain('data-testid="guide-recharge"')
    expect(render([guideTool({ source: 'manual' })], { onFailureAction: () => undefined })).not.toContain('data-testid="guide-recharge"')
    expect(render([guideTool({ configured: false, source: 'none' })], { onFailureAction: () => undefined })).not.toContain('data-testid="guide-recharge"')
    expect(render([guideTool()])).not.toContain('data-testid="guide-recharge"')
    stubResumedGuide('claude', 'connect')
    expect(render([guideTool()], { onFailureAction: () => undefined })).not.toContain('data-testid="guide-recharge"')
  })

  // 主路卡点 F3：余额 $0 时「前往充值」排在最底下，要往下翻才看得到。
  it('leads with the empty wallet and puts top-up first when the current account has nothing to spend', () => {
    stubResumedGuide('claude', 'ready')
    const markup = render([guideTool()], { onFailureAction: () => undefined, walletEmpty: true })
    expect(markup).toContain('data-testid="guide-wallet-empty"')
    expect(markup).toContain('当前账号余额为 $0。使用此账号按余额计费时，请先充值。')
    expect(markup).not.toContain('已准备好。打开工具，即可开始第一次任务。')
    expect(markup.match(/data-testid="guide-recharge-button"/g)).toHaveLength(1)
    // 紧跟在顶上那句后面，排在结果卡、第一句话前面。
    expect(markup.indexOf('data-testid="guide-recharge-button"')).toBeLessThan(markup.indexOf('data-testid="guide-result"'))
    expect(markup.indexOf('data-testid="guide-recharge-button"')).toBeLessThan(markup.indexOf('data-testid="guide-first-run"'))
    expect(markup).toMatch(/class="[^"]*xm-btn-primary[^"]*"[^>]*data-testid="guide-recharge-button"/)
    // 「打开」照样能点，只是不再抢主按钮。
    expect(markup).toMatch(/class="[^"]*xm-btn-secondary[^"]*"[^>]*data-testid="guide-open-tool"/)
    expect(markup).not.toMatch(/data-testid="guide-open-tool"[^>]*disabled/)
    // D47：下面的结果卡跟着说先充值，不再两句叫人去打开。
    expect(markup).toContain('已读取设置。')
    expect(markup).toContain('>请先充值<')
    expect(markup).toContain('余额到账后，请打开工具发送一条消息，确认能否收到回复。')
    expect(markup).not.toContain('打开工具验证')
    stubResumedGuide('chat', 'ready')
    const chat = render([guideTool()], { onFailureAction: () => undefined, walletEmpty: true })
    expect(chat).toContain('data-testid="guide-wallet-empty"')
    expect(chat).toMatch(/class="[^"]*xm-btn-secondary[^"]*"[^>]*data-testid="guide-chat"/)
  })

  // W9：自称一律「星芒」。
  it('opens the chat route with 星芒 as the name of the app', () => {
    stubResumedGuide('chat', 'ready')
    const markup = render([guideTool()])
    expect(markup).toContain('请从一个问题开始，逐步熟悉星芒。')
    expect(markup).not.toContain('AI 工作台')
  })

  // 0.2.25 侧栏的「聊天」已是「创作」，提问不用密钥（yoyo 2026-11-26「引导跟创作走」）。
  it('points the chat route at 创作 and promises no key on the way', () => {
    stubResumedGuide('chat', 'prepare')
    expect(render([guideTool()])).toContain('在「创作」中直接提问，费用从当前账号余额扣除。')
    stubResumedGuide('chat', 'connect')
    expect(render([guideTool()])).toContain('创作与各工具共用当前账号的余额。')
    const guest = render([guideTool()], { signedIn: false, accountName: null })
    expect(guest).toContain('登录后即可使用')
    expect(guest).toContain('登录后即可在「创作」中提问，无需任何配置。')
    expect(guest).not.toContain('密钥')
    stubResumedGuide('chat', 'ready')
    expect(render([guideTool()])).toMatch(/data-testid="guide-chat"[^>]*>(?:(?!<\/button>).)*前往创作/)
  })

  it('keeps the ready wording when the empty wallet is not what the tool spends', () => {
    stubResumedGuide('claude', 'ready')
    for (const tool of [guideTool({ source: 'official' }), guideTool({ source: 'manual' })]) {
      const markup = render([tool], { onFailureAction: () => undefined, walletEmpty: true })
      expect(markup).not.toContain('data-testid="guide-wallet-empty"')
      expect(markup).toContain('已准备好。打开工具，即可开始第一次任务。')
    }
    const funded = render([guideTool()], { onFailureAction: () => undefined })
    expect(funded).not.toContain('data-testid="guide-wallet-empty"')
    expect(funded).toMatch(/class="[^"]*xm-btn-primary[^"]*"[^>]*data-testid="guide-open-tool"/)
    expect(funded).toMatch(/class="[^"]*xm-btn-ghost[^"]*"[^>]*data-testid="guide-recharge-button"/)
  })

  it('does not offer a folder for the desktop app, the chat route or a tool that is not ready', () => {
    stubResumedGuide('codexDesktop', 'ready')
    expect(render([guideTool({ id: 'codexDesktop', opensIn: 'newFolder' })])).not.toContain('data-testid="guide-open-tool-choose-folder"')
    stubResumedGuide('chat', 'ready')
    expect(render([guideTool({ opensIn: 'newFolder' })])).not.toContain('data-testid="guide-open-tool-choose-folder"')
    stubResumedGuide('claude', 'ready')
    expect(render([guideTool({ configured: false, source: 'none', opensIn: 'newFolder' })])).not.toContain('data-testid="guide-open-tool-choose-folder"')
  })

  it('leaves the earlier steps unchanged', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([guideTool()])
    expect(markup).toContain('data-guide-step="connect"')
    expect(markup).not.toContain('data-testid="guide-first-run"')
  })

  it('adds no official-account note for the tools that have no such limit', () => {
    for (const id of ['claude', 'codex', 'grok'] as const) {
      stubResumedGuide(id, 'connect')
      expect(render([guideTool({ id, source: 'official' })])).not.toContain('data-testid="guide-official-note"')
    }
  })

  // Gemini CLI 下线（yoyo 2026-10-14）：第一步不再列它，上次停在它那一条的也不再把它选上。
  it('never offers the retired Gemini CLI as a way to start', () => {
    for (const platform of ['win', 'mac', 'linux'] as const) {
      const markup = render([], { platform })
      expect(markup).not.toContain('guide-route-gemini')
      expect(markup).not.toContain('Gemini')
    }
    stubResumedGuide('gemini', 'prepare')
    const resumed = render([])
    expect(resumed).toContain('data-guide-step="choose"')
    expect(resumed).toContain('data-guide-route="codexDesktop"')
    expect(resumed).not.toContain('Gemini')
  })

  it('leaves one install button when the app can prepare the missing runtime itself', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool({ installed: false, configured: false, source: 'none', runtimeReady: false, runtimeAutoPrepare: true })], { onInstallRuntime: async () => undefined })
    expect(markup).not.toContain('data-testid="guide-node"')
    expect(markup).toContain('安装时将一并安装')
    expect(markup).toMatch(/<button[^>]*data-testid="guide-install"(?![^>]*disabled)/)
    expect(markup).not.toMatch(/Node\.js 和 Python|PATH|LTS/)
  })

  // 要 Python 的只有已下线的 Gemini CLI：在用的命令行工具准备这一步不再多一行 Python，也不因为它拦着「安装」和「下一步」。
  it('never asks a command-line tool for Python', () => {
    for (const id of ['claude', 'codex', 'grok'] as const) {
      stubResumedGuide(id, 'prepare')
      const missing = render([guideTool({ id, installed: false, configured: false, source: 'none', runtimeReady: true })], { platform: 'linux' })
      expect(missing).not.toContain('data-testid="guide-python-step"')
      expect(missing).not.toContain('data-testid="guide-python"')
      expect(missing).toMatch(/<button[^>]*data-testid="guide-install"(?![^>]*disabled)/)
      expect(missing).not.toContain('Python')
      expect(guideCanSkipConnect(id, guideTool({ id }), true)).toBe(true)
    }
  })

  // 0.2.12～0.2.13 在这里按 Windows 账户类型提醒「装完可能打不开」，是误报，已撤掉。
  it('lets the Codex desktop app install without an account warning', () => {
    stubResumedGuide('codexDesktop', 'prepare')
    const markup = render([guideTool({ id: 'codexDesktop', installed: false, configured: false, source: 'none', installMode: 'managed' })])
    expect(markup).not.toMatch(/Administrator|用户账户控制|可能打不开/)
    expect(markup).toMatch(/<button[^>]*data-testid="guide-install"(?![^>]*disabled)/)
  })

  // 工具已经装了、Node 却太旧：这时没有「安装」可点，运行环境那一行必须留着自己的按钮。
  it('keeps the runtime button when the tool is installed but its runtime is not ready', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool({ runtimeReady: false, runtimeAutoPrepare: true })], { onInstallRuntime: async () => undefined })
    expect(markup).toContain('data-testid="guide-node"')
    expect(markup).not.toContain('data-testid="guide-install"')
  })

  it('keeps the old step-by-step preparation where the runtime has to be installed by hand', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool({ installed: false, runtimeReady: false })], { platform: 'mac', onInstallRuntime: async () => undefined })
    expect(markup).toContain('data-testid="guide-node"')
    expect(markup).toMatch(/<button[^>]*data-testid="guide-install"[^>]*disabled/)
  })

  // Linux 版拆分 ②：Linux 上 Node.js 由本软件准备时，不再说「在应用外安装」、按钮也不叫「安装指南」。
  it('lets a Linux customer install a CLI with one button once the app prepares Node.js', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool({ installed: false, runtimeReady: false, runtimeAutoPrepare: true })], { platform: 'linux', onInstallRuntime: async () => undefined })
    expect(markup).toContain('安装时将一并安装')
    expect(markup).toMatch(/<button[^>]*data-testid="guide-install"(?![^>]*disabled)/)
    expect(markup).not.toContain('data-testid="guide-node"')
    expect(markup).not.toContain('在应用外安装')
  })

  // Mac 上 Node.js 也是本软件准备的（第十六批 2）：这一行以前照旧叫人去应用外装，点下去其实是
  // 星芒自己去下（已知9）。现在和 Linux 一样按能力判断。
  it('offers the one-click runtime button on Linux and Mac when the installed tool needs a newer Node.js', () => {
    for (const platform of ['linux', 'mac'] as const) {
      stubResumedGuide('claude', 'prepare')
      const markup = render([guideTool({ runtimeReady: false, runtimeAutoPrepare: true })], { platform, onInstallRuntime: async () => undefined })
      expect(markup).toMatch(/data-testid="guide-node"[^>]*>.*一键安装/)
      expect(markup).toContain('命令行工具需要运行环境')
      expect(markup).not.toContain('安装指南')
      expect(markup).not.toContain('在应用外安装')
      vi.unstubAllGlobals()
    }
  })

  it('keeps the by-hand wording on Linux and Mac when the app cannot prepare Node.js', () => {
    for (const platform of ['linux', 'mac'] as const) {
      stubResumedGuide('claude', 'prepare')
      const markup = render([guideTool({ runtimeReady: false, runtimeAutoPrepare: false })], { platform, onInstallRuntime: async () => undefined })
      expect(markup).toContain('在应用外安装完成后回来重新检测')
      expect(markup).toMatch(/data-testid="guide-node"[^>]*>.*安装指南/)
      vi.unstubAllGlobals()
    }
  })

  // 全面检测 Q50：装着 2.1.42 也说「已经装好」，人要到打开工具才发现差了一截。
  it('says an installed tool is out of date and offers the update without blocking the next step', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool({ version: '2.1.42', update: { version: '2.1.277', target: '2.1.277', newer: true, knownIssue: false, manualHint: null } })])
    expect(markup).toContain('Claude Code 已安装，但版本较旧，建议先点击「更新」。也可不更新，直接点击「下一步」。')
    expect(markup).toContain('已安装 v2.1.42，新版是 2.1.277')
    expect(markup).toMatch(/data-testid="guide-tool-status"[^>]*>可更新</)
    expect(markup).toMatch(/<button[^>]*data-testid="guide-update"(?![^>]*disabled)/)
    expect(markup).toMatch(/<button[^>]*data-testid="guide-next"(?![^>]*disabled)/)
  })

  it('calls a version with a known problem what it is and stops advertising the skip', () => {
    stubResumedGuide('codex', 'prepare')
    const markup = render([guideTool({ id: 'codex', version: '0.155.0', update: { version: '0.155.1', target: '0.155.1', newer: true, knownIssue: true, manualHint: null } })])
    expect(markup).toContain('Codex CLI 已安装，但该版本存在已知问题，使用时可能出错，建议先点击「更新」。')
    expect(markup).not.toContain('不更新也能')
    expect(markup).toMatch(/data-testid="guide-tool-status"[^>]*>有已知问题</)
    expect(markup).toMatch(/<button[^>]*data-testid="guide-next"(?![^>]*disabled)/)
  })

  it('points a tool installed some other way at its own updater instead of offering a button', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool({ version: '2.1.42', update: { version: '2.1.277', target: '2.1.277', newer: true, knownIssue: false, manualHint: '该版本由官方安装器管理，请用它自己的方式更新' } })])
    expect(markup).toContain('data-testid="guide-update-manual"')
    expect(markup).toContain('建议先用它原来的方式更新')
    expect(markup).not.toContain('data-testid="guide-update"')
  })

  it('keeps the plain installed wording when nothing needs updating, and says nothing until the tool is ready', () => {
    stubResumedGuide('claude', 'prepare')
    const current = render([guideTool({ version: '2.1.277' })])
    expect(current).toContain('Claude Code 已安装。')
    expect(current).toMatch(/data-testid="guide-tool-status"[^>]*>已安装</)
    expect(current).toContain('已安装 v2.1.277，可继续设置')
    expect(current).not.toContain('data-testid="guide-update"')
    const offer = { version: '2.1.277', target: '2.1.277', newer: true, knownIssue: false, manualHint: null }
    const notReady = render([guideTool({ version: '2.1.42', runtimeReady: false, update: offer })], { onInstallRuntime: async () => undefined })
    expect(notReady).not.toContain('data-testid="guide-update"')
    expect(notReady).not.toContain('版本较旧')
  })
})

// yoyo 2026-12-13 点「不让装」、字回「装前登录字」：没登录、余额为 $0 时「准备工具」这一步的安装、更新换字，点了去登录或去充值。
describe('renderer-v2 start guide install gate', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const missing = { installed: false, configured: false, source: 'none' as const, runtimeReady: true }
  const offer = { version: '2.1.277', target: '2.1.277', newer: true, knownIssue: false, manualHint: null }

  it('asks a signed-out customer to log in before installing and replaces the old account line', () => {
    stubResumedGuide('claude', 'prepare')
    const markup = render([guideTool(missing)], { signedIn: false, installGate: 'login' })
    expect(markup).toMatch(/<button[^>]*data-testid="guide-install"(?![^>]*disabled)[^>]*>.*登录后安装<\/span><\/button>/)
    expect(markup).toMatch(/data-testid="guide-install-gate-note" data-gate="login"[^>]*>.*请先登录账号，登录后即可安装。/)
    expect(markup).not.toContain('登录后会自动连接账号。')
  })

  it('asks for a top-up before installing when the current account has nothing to spend', () => {
    stubResumedGuide('codexDesktop', 'prepare')
    const markup = render([guideTool({ id: 'codexDesktop', ...missing, installMode: 'managed' })], { installGate: 'recharge', walletEmpty: true })
    expect(markup).toMatch(/data-testid="guide-install"[^>]*>.*充值后安装<\/span><\/button>/)
    expect(markup).toMatch(/data-gate="recharge"[^>]*>.*当前账号余额为 \$0，充值后即可安装。/)
    expect(markup).not.toContain('安装完成后前往「个人中心」充值')
  })

  it('renames the update button the same way and leaves the switch back to the recommended version as it is', () => {
    stubResumedGuide('claude', 'prepare')
    const update = render([guideTool({ version: '2.1.42', update: offer })], { signedIn: false, installGate: 'login' })
    expect(update).toMatch(/data-testid="guide-update"[^>]*>.*登录后更新<\/span><\/button>/)
    expect(update).toContain('data-testid="guide-install-gate-note"')
    const recharge = render([guideTool({ version: '2.1.42', update: offer })], { installGate: 'recharge' })
    expect(recharge).toMatch(/data-testid="guide-update"[^>]*>.*充值后更新<\/span><\/button>/)
    const back = render([guideTool({ version: '2.1.300', update: { ...offer, newer: false } })], { installGate: 'recharge' })
    expect(back).toMatch(/data-testid="guide-update"[^>]*>.*切换到推荐版本<\/span><\/button>/)
    expect(back).not.toContain('data-testid="guide-install-gate-note"')
  })

  it('leaves the install guide, an installed tool and an ungated account alone', () => {
    stubResumedGuide('claude', 'prepare')
    const external = render([guideTool({ ...missing, installMode: 'external' })], { signedIn: false, installGate: 'login' })
    expect(external).toMatch(/data-testid="guide-install"[^>]*>.*安装指南<\/span><\/button>/)
    expect(external).not.toContain('data-testid="guide-install-gate-note"')
    expect(external).toContain('登录后会自动连接账号。')
    const installed = render([guideTool({ version: '2.1.277' })], { installGate: 'recharge' })
    expect(installed).not.toContain('data-testid="guide-install-gate-note"')
    const open = render([guideTool(missing)])
    expect(open).toMatch(/data-testid="guide-install"[^>]*>.*安装<\/span><\/button>/)
    expect(open).not.toMatch(/(登录|充值)后安装/)
    expect(open).not.toContain('data-testid="guide-install-gate-note"')
  })

  it('comes back to the prepare step after logging in from 登录后安装', () => {
    const handoff = JSON.stringify({ version: 1, at: Date.now(), route: 'grok', step: 'prepare' })
    vi.stubGlobal('window', { localStorage: { getItem: (key: string) => key === 'xingmang-ui-v2:guide-login-handoff' ? handoff : null, setItem: () => undefined, removeItem: () => undefined } })
    const markup = render([guideTool({ id: 'grok', ...missing })])
    expect(markup).toContain('data-guide-step="prepare"')
    expect(markup).toContain('Grok')
    const signedOut = render([guideTool({ id: 'grok', ...missing })], { signedIn: false })
    expect(signedOut).not.toContain('data-guide-step="prepare"')
  })
})

describe('guide setup result card', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('shows detected installation and billing separately from an unfinished first task', () => {
    stubResumedGuide('codexDesktop', 'ready')
    const markup = render([guideTool({ id: 'codexDesktop', version: '1.2.3' })])
    expect(markup).toContain('data-testid="guide-result"')
    expect(markup).toContain('data-testid="guide-result-install"')
    expect(markup).toContain('已安装（版本 1.2.3）')
    expect(markup).toContain('data-testid="guide-result-billing"')
    expect(markup).toContain('从当前账号余额扣除。')
    expect(markup).toContain('Codex 桌面端 已准备好。打开工具，即可开始第一次任务。')
    expect(markup).toContain('data-testid="guide-first-task-copy"')
    expect(markup).toContain('data-testid="guide-ready-rescan"')
    expect(markup).not.toContain('data-testid="guide-switched-note"')
  })

  it('keeps official login pending and gives no first task when connection is missing', () => {
    stubResumedGuide('codexDesktop', 'connect')
    const markup = render([guideTool({ id: 'codexDesktop', source: 'official', officialLoginRequired: true })])
    expect(markup).toContain('data-testid="guide-result-connection"')
    expect(markup).toContain('ChatGPT 账号，未登录')
    expect(markup).toContain('不扣除当前账号余额')
    expect(markup).not.toContain('data-testid="guide-first-task-copy"')
  })

  // D46（新手流程 N5）：一切正常时结果卡收成一行，有一行要人看一眼才整张摊开。
  it('folds an all-clear result into one line and spreads it out when something needs a look', () => {
    stubResumedGuide('claude', 'ready')
    const clear = render([guideTool({ version: '2.1.319' })], { accountName: 'peaker' })
    expect(clear).toContain('data-collapsed="true"')
    expect(clear).toContain('已安装（版本 2.1.319）')
    expect(clear).toContain('当前账号 peaker')
    expect(clear).toContain('费用：从当前账号余额扣除。')
    expect(clear).not.toContain('data-testid="guide-result-next"')
    expect(clear).not.toContain('>安装情况<')
    expect(clear).not.toContain('已读取设置，请打开工具验证。')
    // 有新版：整张摊开，说清能以后再更新。
    const update = render([guideTool({ version: '2.1.300', update: { version: '2.1.319', target: '2.1.319', newer: true, knownIssue: false, manualHint: null } })])
    expect(update).not.toContain('data-collapsed')
    expect(update).toContain('data-testid="guide-result-next"')
    // 余额 $0：「先充值」那一行要看到。
    const empty = render([guideTool()], { onFailureAction: () => undefined, walletEmpty: true })
    expect(empty).not.toContain('data-collapsed')
    expect(empty).toContain('>请先充值<')
    // 桌面端用密钥连的，那句「切到 Codex」不看就会报错。
    stubResumedGuide('codexDesktop', 'ready')
    expect(render([guideTool({ id: 'codexDesktop' })])).toContain('将模式切换为「Codex」')
    // 第 3 步那张不收。
    stubResumedGuide('claude', 'connect')
    expect(render([guideTool({ source: 'manual' })])).not.toContain('data-collapsed')
  })

  it('takes back readiness when the installed status is no longer confirmed', () => {
    stubResumedGuide('codexDesktop', 'ready')
    const markup = render([guideTool({ id: 'codexDesktop', installed: false })])
    expect(markup).toContain('尚未安装')
    expect(markup).toMatch(/<button[^>]*data-testid="guide-open-tool"[^>]*disabled/)
    expect(markup).not.toContain('data-testid="guide-first-task-copy"')
  })
})

describe('guide install failure wording', () => {
  it('names the stage that failed and points at the retry button', () => {
    const runtime = guideInstallFailure(new Error('Node.js 运行环境安装失败，Claude Code 尚未开始安装。下载 Node.js 时 ETIMEDOUT'), 'Claude Code').message
    expect(runtime).toBe('运行环境安装失败（下载超时），Claude Code 尚未开始安装。请点击「重试」；如仍失败，请点击「需要帮助」。')
    const tool = guideInstallFailure(new Error('Claude Code 安装失败：ENOSPC: no space left on device'), 'Claude Code').message
    expect(tool).toBe('Claude Code 安装失败（磁盘可用空间不足）。请点击「重试」；如仍失败，请点击「需要帮助」。')
    expect(guideInstallFailure(new Error('something odd'), 'Codex').message).toBe('Codex 安装失败（未能识别问题类型，原始信息如下）。请点击「重试」；如仍失败，请点击「需要帮助」。')
  })

  it('never borrows the login wording about the Xingmang server or kept input', () => {
    const message = guideInstallFailure(new Error('fetch failed'), 'Codex').message
    expect(message).not.toMatch(/星芒服务器|输入已保留/)
    expect(message).toContain('网络连接失败')
    expect(guideInstallFailure(new Error('HTTP 401 unauthorized'), 'Codex').message).toBe('Codex 安装失败（未能识别问题类型，原始信息如下）。请点击「重试」；如仍失败，请点击「需要帮助」。')
  })

  // 认出原因以后原话折起来，普通账号那句「换管理员账号去装 / 联系 IT」得接在红字里才看得见（#1096）。
  // 主进程那句说的是错误框的「重试」，引导里那颗按钮也叫「重试」，原样接上、不再换字。
  it('keeps the account-specific next step in view when the administrator prompt was declined', () => {
    const standardAdvice = '此 Windows 账号没有管理员权限，无法完成安装。请先使用管理员账号登录 Windows，并在星芒中完成 Node.js 的安装，安装后本机所有 Windows 账号均可使用；随后切换回此账号并点击「重试」。公司或学校的电脑请联系 IT 协助。'
    const standard = guideInstallFailure(new Error(`Node.js 运行环境安装失败，Claude Code 尚未开始安装。Node.js 自动安装失败：已取消管理员授权，Node.js 安装未开始。${standardAdvice}`), 'Claude Code')
    expect(standard.message).toBe(`运行环境安装失败（未获得管理员授权），Claude Code 尚未开始安装。${standardAdvice}请点击「重试」；如仍失败，请点击「需要帮助」。`)
    expect(standard.message).not.toContain('「再试一次」')
    expect(standard.reason).toBe('未获得管理员授权')
    expect(guideInstallFailure(new Error('已取消管理员授权，Codex 桌面端安装未开始。重新点击安装即可再次授权。'), 'Codex 桌面端').message)
      .toBe('Codex 桌面端 安装失败（未获得管理员授权）。重新点击安装即可再次授权。请点击「重试」；如仍失败，请点击「需要帮助」。')
    // 以前那句短的后面没有下一步，红字照常。
    expect(guideInstallFailure(new Error('Node.js 运行环境安装失败，Claude Code 尚未开始安装。Node.js 自动安装失败：已取消管理员授权，Node.js 尚未安装。'), 'Claude Code').message)
      .toBe('运行环境安装失败（未获得管理员授权），Claude Code 尚未开始安装。请点击「重试」；如仍失败，请点击「需要帮助」。')
    expect(guideInstallExits(new Error(`未获得管理员权限，Node.js 安装已停止。${standardAdvice}`)).map((action) => action.id)).toEqual(['support'])
  })

  // 主进程那句只说原因、下一步留给错误目录；引导以前只放标题，「换个网络（比如手机热点）」客户看不到（主路卡点 F12）。
  it('tells a network failure to try another network with the catalog wording and the guide button name', () => {
    const intercepted = guideInstallFailure(new Error('Claude Code 安装失败：npm 官方源：安全证书未通过校验（错误码 SELF_SIGNED_CERT_IN_CHAIN）。'), 'Claude Code', false, true)
    expect(intercepted.message).toBe('Claude Code 安装失败（连接被网络拦截）。连接途中有网络设备替换了证书（运营商、公司或学校网络较常见）。请稍候一两分钟后重试；如仍失败，请切换网络（如手机热点），公司或学校网络请联系网络管理员。')
    expect(intercepted.reason).toBe('连接被网络拦截')
    expect(intercepted.detail).toContain('SELF_SIGNED_CERT_IN_CHAIN')
    expect(guideInstallFailure(new Error('Codex CLI 安装失败：npm 官方源：无法解析下载源地址（错误码 ENOTFOUND）。'), 'Codex').message)
      .toBe('Codex 安装失败（无法连接下载源）。本机暂时无法连接下载服务器，已安装的工具不受影响。请检查网络或切换网络（如手机热点）后点击「重试」。')
    expect(guideInstallFailure(new Error('Claude Code 安装失败：npm 官方源：安全证书未通过校验（错误码 CERT_HAS_EXPIRED）。'), 'Claude Code').message)
      .toBe('Claude Code 安装失败（证书日期校验失败）。通常是本机系统时间不准确，证书是否过期以本机时钟为准。请将系统时间设为自动同步并确认时区后重试；如时间无误，请切换网络。')
    // 运行环境那一段没装上也是同一句下一步。
    expect(guideInstallFailure(new Error('Node.js 运行环境安装失败，Claude Code 尚未开始安装。下载 Node.js 时 ECONNRESET'), 'Claude Code').message)
      .toBe('运行环境安装失败（无法连接下载源），Claude Code 尚未开始安装。本机暂时无法连接下载服务器，已安装的工具不受影响。请检查网络或切换网络（如手机热点）后点击「重试」。')
  })

  it('keeps the next step the main process wrote when the official registry check could not connect', () => {
    const network = guideInstallFailure(new Error('Claude Code 安装失败：安装前需先在 npm 官方源核对安装清单，此步骤连接失败（错误码 ENOTFOUND）。请更换网络（如手机热点）后重试。'), 'Claude Code')
    expect(network.message).toBe('Claude Code 安装失败（无法连接工具的官方下载站）。请更换网络（如手机热点）后重试。请点击「重试」；如仍失败，请点击「需要帮助」。')
    expect(network.reason).toBe('无法连接工具的官方下载站')
    expect(guideInstallFailure(new Error('Claude Code 安装失败：安装前需先在 npm 官方源核对安装清单，此步骤连接失败（错误码 ECONNRESET）。请在「设置 › 网络加速」中开启加速后重试。'), 'Claude Code').message)
      .toBe('Claude Code 安装失败（无法连接工具的官方下载站）。请在「设置 › 网络加速」中开启加速后重试。请点击「重试」；如仍失败，请点击「需要帮助」。')
  })
})

describe('guide install failure exits', () => {
  const outdatedNode = new Error(`Claude Code 安装失败：npm 官方源：SELF_SIGNED_CERT_IN_CHAIN。${toolCertificateMessages.outdatedNode}`)

  it('offers the Node.js replacement where this app can do it and says the guide carries on', () => {
    expect(guideInstallExits(outdatedNode, true).map((action) => action.id)).toEqual(['replaceNode', 'log'])
    expect(guideInstallFailure(outdatedNode, 'Claude Code', true).message).toBe('Claude Code 安装失败：本机 Node.js 版本过旧，无法识别企业证书。请点击「更新 Node.js」，更新后将自动继续安装。')
  })

  it('falls back to support where the replacement is out of reach', () => {
    expect(guideInstallExits(outdatedNode, false).map((action) => action.id)).toEqual(['log', 'support'])
    expect(guideInstallFailure(outdatedNode, 'Claude Code', false).message).toContain('请点击「重试」；如仍失败，请点击「需要帮助」')
  })

  it('borrows the error dialog exits for the other install failures', () => {
    expect(guideInstallExits(new Error('Claude Code 安装失败：ENOSPC: no space left on device')).length).toBeGreaterThan(0)
    expect(guideInstallExits(new Error('Claude Code 安装失败：ENOSPC: no space left on device')).map((action) => action.id)).not.toContain('retry')
  })

  it('always leaves at least a way to reach support', () => {
    expect(guideInstallExits(new Error('something odd'))).toEqual([{ id: 'support', label: '联系客服' }])
  })
})

describe('guide step failure wording', () => {
  it('names the kind of failure instead of blaming the Xingmang server', () => {
    const runtime = guideStepFailure(new Error('Node.js 下载超时，请检查网络后重试'), '准备环境').message
    expect(runtime).toBe('准备环境失败：下载超时。下载未完成，已安装的工具不受影响。')
    expect(guideStepFailure(new Error('ETIMEDOUT'), '检测工具').message).toBe('检测工具失败：网络连接失败。请检查网络后点击「重试」。')
    expect(guideStepFailure(new Error('EPERM: operation not permitted'), '准备环境').message).toContain('无法写入安装目录')
  })

  it('tells a switch that could not write the config file what to close and which buttons to press (known 29)', () => {
    // 以前叫人去查安装目录的写入权限，可「改用当前账号」写的是工具的配置文件；
    // 目录里那句说的「重试」「联系客服」在引导里叫「重试」「复制给客服」。
    const raw = "Claude Code 改用当前账号未完成：EPERM: operation not permitted, open 'C:\\Users\\alice\\.claude\\settings.json'。已恢复到切换前的配置。"
    const failure = guideStepFailure(new Error(raw), '改用当前账号', true)
    expect(failure.message).toBe('改用当前账号失败：无法写入配置文件。通常是安全软件拦截或文件被其他程序占用。请关闭正在使用该工具的窗口后点击「重试」，如仍失败，请点击「复制给客服」并发送给客服。')
    expect(failure.reason).toBe('无法写入配置文件')
    expect(failure.detail).toContain('EPERM')
    expect(failure.detail).not.toContain('alice')
    expect(guideStepFailure(new Error(raw), '改用当前账号').message).toMatch(/请关闭正在使用该工具的窗口后点击「重试」，如仍失败，请点击「需要帮助」。$/)
    expect(guideStepFailure(new Error('切换前的备份未完成，已取消切换，配置未改动：EACCES: permission denied'), '改用当前账号', true).reason).toBe('无法写入配置文件')
    // 装东西的几步照旧是安装目录。
    expect(guideStepFailure(new Error('EPERM: operation not permitted'), '准备环境', true).reason).toBe('无法写入安装目录')
  })

  it('tells a switch refused by a root-owned settings folder or a read-only file what it really is (D15)', () => {
    // 主进程查出是哪一种时（config-files-context.ts 的 explainConfigWriteFailure）那半句，经 account-source-switch 包一层。
    const adminOwned = guideStepFailure(new Error(`Claude Code 改用当前账号未完成：${configWriteBlockerMessage('adminOwned', 'EACCES')}。已恢复到切换前的配置。`), '改用当前账号', true)
    expect(adminOwned.message).toBe('改用当前账号失败：无法写入配置文件。该工具的设置文件夹归管理员所有，通常是之前以管理员身份运行过该工具，星芒无法修改。请点击「复制给客服」，客服将指导您恢复。')
    expect(adminOwned.reason).toBe('无法写入配置文件')
    const readOnly = guideStepFailure(new Error(`Codex CLI 改用当前账号未完成：${configWriteBlockerMessage('readOnly', 'EPERM')}。已恢复到切换前的配置。`), '改用当前账号', true)
    expect(readOnly.message).toBe('改用当前账号失败：无法写入配置文件。该文件已设为只读，星芒未作修改。如需写入，请先取消只读属性。')
    expect(readOnly.reason).toBe('无法写入配置文件')
  })

  it('puts the linked config file and what to do about it on the red line instead of the folded raw text', () => {
    // 主进程那句（electron/config-link-refusal.ts）经 account-source-switch 包一层后的样子（#1100 第2条）。
    const raw = '改用当前账号未完成：用户文件夹里的 .claude/settings.json 是一个链接。为保障安全，星芒不会写入链接，原有设置未改动。请将其替换为普通文件后重试。已恢复到切换前的配置。'
    const failure = guideStepFailure(new Error(raw), '改用当前账号', true)
    expect(failure.message).toBe('改用当前账号失败：用户文件夹里的 .claude/settings.json 是一个链接。为保障安全，星芒不会写入链接，原有设置未改动。请将其替换为普通文件后重试。如需协助，请点击「复制给客服」并发送给客服。')
    expect(failure.reason).toBe('配置文件为链接')
    // 包在外面的那层（已恢复到切换前的配置）还在原始信息（供客服查看）里。
    expect(failure.detail).toBe(raw)
    expect(guideStepFailure(new Error(raw), '改用当前账号').message).toMatch(/如需协助，请点击「需要帮助」。$/)
  })

  it('keeps a Chinese reason the main process already wrote, with paths redacted', () => {
    expect(guideStepFailure(new Error('请先确认账号连接，再打开工具。'), '打开工具').message).toBe('请先确认账号连接，再打开工具。')
    expect(guideStepFailure(new Error('找不到 C:\\Users\\alice\\.codex\\config.toml'), '确认连接').message).not.toContain('alice')
  })

  it('does not show an English failure as is because its redacted path reads as Chinese', () => {
    // 脱敏后的占位词「本机路径」本身是汉字，以前这句英文整句上屏（第三十批 A）。
    const failure = guideStepFailure(new Error("ENOENT: no such file or directory, open 'C:\\Users\\张三\\.codex\\auth.json'"), '确认连接', true)
    expect(failure.message).toBe('确认连接失败（未能识别问题类型，原始信息如下）。请点击「重试」；如仍失败，请点击「复制给客服」并发送给客服。')
    expect(failure.detail).toBe("ENOENT: no such file or directory, open '本机路径")
  })

  it('never borrows the login wording', () => {
    for (const reason of ['fetch failed', 'something odd', 'Node.js 下载超时，请检查网络后重试', '请先确认账号连接，再打开工具。']) {
      expect(guideStepFailure(new Error(reason), '打开工具').message).not.toMatch(/星芒服务器|输入已保留/)
    }
    expect(guideStepFailure(new Error('something odd'), '打开工具').message).toBe('打开工具失败（未能识别问题类型，原始信息如下）。请点击「重试」；如仍失败，请点击「需要帮助」。')
  })
})

describe('guide failure reason and raw text for support', () => {
  it('keeps the raw text when the reason is not recognised and points at copying it for support', () => {
    const failure = guideInstallFailure(new Error('npm ERR! code E999 weird thing'), 'Claude Code', false, true)
    expect(failure.message).toBe('Claude Code 安装失败（未能识别问题类型，原始信息如下）。请点击「重试」；如仍失败，请点击「复制给客服」并发送给客服。')
    expect(failure.reason).toBeUndefined()
    expect(failure.detail).toBe('npm ERR! code E999 weird thing')
  })

  it('keeps the raw text folded behind a recognised reason', () => {
    const failure = guideInstallFailure(new Error('Claude Code 安装失败：ENOSPC: no space left on device'), 'Claude Code', false, true)
    expect(failure.reason).toBe('磁盘可用空间不足')
    expect(failure.detail).toContain('ENOSPC')
    expect(failure.message).toContain('如仍失败，请点击「需要帮助」')
  })

  it('drops nothing on the step failures either and masks keys', () => {
    const failure = guideStepFailure(new Error('helper said no for sk-abcdefghijklmnopqrstuvwxyz0123456789'), '改用当前账号', true)
    expect(failure.message).toContain('（未能识别问题类型，原始信息如下）')
    expect(failure.message).toContain('请点击「复制给客服」并发送给客服')
    expect(failure.detail).toBe('helper said no for [REDACTED]')
  })

  it('masks keys in a Chinese reason shown as is and keeps no duplicate raw text', () => {
    const failure = guideStepFailure(new Error('写入失败，密钥 sk-abcdefghijklmnopqrstuvwxyz0123456789 不对'), '确认连接', true)
    expect(failure.message).not.toContain('abcdefghijklmnopqrstuvwxyz')
    expect(failure.detail).toBeUndefined()
  })

  it('names the guide step and tool for the support bundle', () => {
    expect(guideSupportAction('安装工具', 'Claude Code')).toBe('新手引导 · 安装 Claude Code')
    expect(guideSupportAction('改用当前账号', 'Codex CLI')).toBe('新手引导 · Codex CLI 改用当前账号')
    expect(guideSupportAction('准备环境', 'Grok CLI')).toBe('新手引导 · 准备环境')
  })
})

describe('guide default route', () => {
  it('keeps where the user left off, otherwise picks the recommended tool when it is shown', () => {
    expect(defaultGuideRoute('grok', ['claude', 'codexDesktop'])).toBe('grok')
    expect(defaultGuideRoute(null, ['claude', 'codexDesktop'])).toBe('codexDesktop')
    expect(defaultGuideRoute(undefined, ['claude', 'codex'])).toBeNull()
  })

  it('opens a fresh guide with the recommended tool selected, first and labelled', () => {
    for (const platform of ['win', 'mac'] as const) {
      const markup = render([], { platform })
      expect(markup).toContain('data-guide-route="codexDesktop"')
      expect(markup.indexOf('guide-route-codexDesktop')).toBeLessThan(markup.indexOf('guide-route-claude'))
      expect(markup).toContain('data-testid="guide-recommended"')
      expect(markup).not.toMatch(/Node\.js|Python/)
      expect(markup).toMatch(/<button[^>]*data-testid="guide-next"(?![^>]*disabled)/)
    }
  })

  it('preselects Codex CLI on Linux, where the desktop app does not exist', () => {
    expect(defaultGuideRoute(null, ['claude', 'codex', 'grok'], 'codex')).toBe('codex')
    const markup = render([], { platform: 'linux' })
    expect(markup).toContain('data-guide-route="codex"')
    expect(markup).not.toContain('guide-route-codexDesktop')
    expect(markup.indexOf('guide-route-codex"')).toBeLessThan(markup.indexOf('guide-route-claude'))
    expect(markup.match(/data-testid="guide-recommended"/g)).toHaveLength(1)
    expect(markup).toMatch(/<button[^>]*data-testid="guide-next"(?![^>]*disabled)/)
  })
})

describe('guide choose step descriptions', () => {
  // v4 第 1 步每项只说这个工具是干什么的；运行环境要不要另外准备，第 2 步的「运行环境」那一行再说。
  it('describes each start option by what it does', () => {
    stubResumedGuide('claude', 'choose')
    const markup = render(['claude', 'codex', 'codexDesktop', 'grok'].map((id) => guideTool({ id: id as GuideToolState['id'] })), { platform: 'win' })
    for (const text of ['在终端中由 AI 阅读项目、修改代码', '终端版，与桌面端共用配置', '无需终端，安装后即可编写代码', '在终端中由 Grok 阅读项目、修改代码', '无需安装，在「创作」中提问', '请选择一项，之后可随时安装其他工具。']) expect(markup).toContain(text)
    expect(markup).not.toContain('运行环境')
  })

  it('does not mention the desktop app beside Codex CLI where there is none', () => {
    stubResumedGuide('codex', 'choose')
    const markup = render([guideTool({ id: 'codex' })], { platform: 'linux' })
    expect(markup).toMatch(/Codex CLI.*?<span>终端版<\/span>/)
    expect(markup).not.toContain('和桌面端共用配置')
  })

  it('still says the runtime needs preparing outside the app on the next step when the app cannot do it', () => {
    stubResumedGuide('claude', 'prepare')
    const external = render([guideTool({ installed: false, runtimeReady: false, runtimeAutoPrepare: false })], { platform: 'linux', onInstallRuntime: async () => undefined })
    expect(external).toContain('运行环境')
    expect(external).toMatch(/data-testid="guide-node"/)
  })
})

describe('guide routes that install nothing', () => {
  it('treats chat and images-and-videos as ready once signed in, without any tool', () => {
    expect(isGuideToolRoute('create')).toBe(false)
    expect(isGuideToolRoute('chat')).toBe(false)
    expect(isGuideToolRoute(null)).toBe(false)
    expect(isGuideToolRoute('codexDesktop')).toBe(true)
    expect(resolveGuideReadiness('create', undefined, false)).toEqual({ prepared: true, connected: false })
    expect(resolveGuideReadiness('create', undefined, true)).toEqual({ prepared: true, connected: true })
  })

  it('lists images-and-videos last, after chat, unless the account cannot use the video page', () => {
    // 不接上一条用例留下的进度：要看的是第一步。
    const html = render([guideTool()], { resumeKey: undefined })
    expect(html.indexOf('在星芒中直接提问')).toBeLessThan(html.indexOf('生成图片和视频'))
    expect(html).toContain('无需安装，在「创作」中使用画布和视频')
    expect(html).toContain('data-testid="guide-route-create"')
    expect(render([guideTool()], { resumeKey: undefined, createAvailable: false })).not.toContain('guide-route-create')
  })
})

describe('guide connect step skipping', () => {
  it('skips only when the account key is already written and the tool is ready', () => {
    expect(guideCanSkipConnect('claude', guideTool(), true)).toBe(true)
    expect(guideCanSkipConnect('codexDesktop', guideTool({ id: 'codexDesktop', runtimeReady: false }), true)).toBe(true)
  })

  it('still stops for third-party config, official accounts, typed keys, a missing key, unfinished preparation and chat', () => {
    expect(guideCanSkipConnect('claude', guideTool({ source: 'unknown' }), true)).toBe(false)
    expect(guideCanSkipConnect('claude', guideTool({ source: 'official' }), true)).toBe(false)
    expect(guideCanSkipConnect('codex', guideTool({ id: 'codex', source: 'official', officialLoginRequired: true }), true)).toBe(false)
    expect(guideCanSkipConnect('claude', guideTool({ source: 'manual' }), true)).toBe(false)
    expect(guideCanSkipConnect('claude', guideTool({ configured: false }), true)).toBe(false)
    expect(guideCanSkipConnect('claude', guideTool({ runtimeReady: false }), true)).toBe(false)
    expect(guideCanSkipConnect('chat', undefined, true)).toBe(false)
    expect(guideCanSkipConnect('create', undefined, true)).toBe(false)
    expect(guideCanSkipConnect(null, guideTool(), true)).toBe(false)
  })

  // D46（新手流程 N5）：「想换密钥或模型，点这里」新手用不着，结果那一行已经写着用的是当前账号。
  it('does not offer to change the key or model on the last step', () => {
    stubResumedGuide('claude', 'ready')
    const markup = render([guideTool()])
    expect(markup).not.toContain('data-testid="guide-connected-note"')
    expect(markup).not.toContain('data-testid="guide-connected-config"')
    expect(markup).not.toContain('想换密钥或模型')
    expect(markup).toContain('data-testid="guide-result-connection"')
  })
})

describe('guide connect step with a key the current account did not write', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  const switchable = { onSwitchAccount: async () => null, accountName: 'peaker' }

  it('offers one button named after the account and hides the grey next button for another site', () => {
    stubResumedGuide('codexDesktop', 'connect')
    const markup = render([guideTool({ id: 'codexDesktop', source: 'unknown', configured: false, keyState: 'otherSite' })], switchable)
    expect(markup).toContain('Codex 桌面端 现在用的不是当前账号的密钥。')
    expect(markup).toContain('点击「改用 peaker」继续')
    expect(markup).toContain('Codex CLI 与 Codex 桌面端共用此设置，将同步修改。')
    expect(markup).toContain('data-testid="guide-switch-account"')
    expect(markup).toContain('>改用 peaker<')
    expect(markup).not.toContain('data-testid="guide-next"')
    expect(markup).not.toContain('data-testid="guide-config"')
    // 界面上不说对方是谁。
    expect(markup).not.toContain('别处')
  })

  it('asks a signed-out user to sign in first', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([guideTool({ source: 'unknown', configured: false, keyState: 'otherSite' })], { ...switchable, signedIn: false, accountName: null })
    expect(markup).toContain('>登录后改用我的账号<')
  })

  it('lets a usable key from another account on this site through, with the switch as a second choice', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([guideTool({ source: 'unknown', keyState: 'otherAccount' })], switchable)
    expect(markup).toContain('当前使用的密钥可能不属于当前账号')
    expect(markup).toContain('用量可能计入其他账号')
    expect(markup).toContain('data-testid="guide-next"')
    expect(markup).not.toMatch(/data-testid="guide-next"[^>]*disabled/)
  })

  it('does not call a changed config somebody else\'s key', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([guideTool({ source: 'unknown', keyState: 'changed' })], switchable)
    expect(markup).toContain('配置在软件之外被改动过')
    expect(markup).not.toContain('不是当前账号的')
  })

  it('names the official account and keeps the switch as a second button', () => {
    stubResumedGuide('codex', 'connect')
    const markup = render([guideTool({ id: 'codex', source: 'official' })], switchable)
    expect(markup).toContain('ChatGPT 账号')
    expect(markup).toContain('data-testid="guide-switch-account"')
    expect(markup).toContain('data-testid="guide-next"')
  })

  it('keeps the old configure path when the caller cannot switch', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([guideTool({ source: 'unknown', configured: false, keyState: 'otherSite' })])
    expect(markup).toContain('data-testid="guide-config"')
    expect(markup).not.toContain('data-testid="guide-switch-account"')
  })
})

describe('guide switch failure exits', () => {
  it('sends a tool the account has not opened to support and a failed undo to the backups page', () => {
    expect(guideFailureExits(new Error('改用当前账号未完成：分组不存在、不可用或名称重复。已恢复到切换前的配置。')).map((action) => action.id)).toEqual(['support'])
    expect(guideFailureExits(new Error('改用当前账号未完成：EPERM。自动恢复也未完成（EPERM），请在「设置 › 备份迁移」中恢复切换前的备份。')).map((action) => action.id)).toEqual(['backups', 'support'])
    expect(guideFailureExits(new Error('改用当前账号未完成：EPERM。自动恢复也未完成（EPERM），请到「备份」里恢复切换前那一份。')).map((action) => action.id)).toEqual(['backups', 'support'])
    expect(guideFailureExits('不过账号余额不足，充值后再试。').map((action) => action.id)).toEqual(['recharge'])
    expect(guideFailureExits(new Error('something odd'))).toEqual([])
  })

  it('offers 找客服 when the switch could not write the config file (known 29, D14)', () => {
    // 已知29 改的只是那句话。出口按「写不进」那一类的按钮走：D14 把它换成「重试、复制路径、找客服」，
    // 引导里「重试」是「重试」、「复制路径」不出，剩下「联系客服」。
    expect(guideFailureExits(new Error("Claude Code 改用当前账号未完成：EPERM: operation not permitted, open 'C:\\Users\\alice\\.claude\\settings.json'。已恢复到切换前的配置。")))
      .toEqual([{ id: 'support', label: '联系客服' }])
  })
})

// 主路卡点 F14：装完自动写密钥没写成时，第 3 步先说首页那句，主按钮是「重新同步」，
// 不再只叫客户「去完成连接配置」自己选来源、密钥、模型。
describe('guide connect step after the account key was not written', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  const unwritten = guideTool({ configured: false, source: 'none', keySyncFailure: { text: 'Claude Code：密钥写入失败，请点击「重新同步」', retry: true } })
  const retry = { onBootstrapRetry: async () => true }

  function buttonClass(markup: string, testId: string): string {
    return new RegExp(`<button class="([^"]*)"[^>]*data-testid="${testId}"`).exec(markup)?.[1] ?? ''
  }

  // W81 W82：「下一步」灰着时悬停说还差什么；那颗配置按钮叫「前往连接」。
  it('says what is missing on the grey next button and names the configure button plainly', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([guideTool({ configured: false, source: 'none' })])
    expect(markup).toMatch(/<button title="请先完成上一项连接"[^>]*data-testid="guide-next"[^>]*disabled/)
    expect(markup).toMatch(/data-testid="guide-config"[^>]*>.*?<span>前往连接<\/span>/)
    expect(markup).not.toContain('去完成连接配置')
    // 连好了就不灰，也不挂这句。
    const connected = render([guideTool()])
    expect(connected).not.toContain('请先完成上一项连接')
    // 正忙着的时候灰着是别的原因，不说这句。
    expect(render([guideTool({ configured: false, source: 'none' })], { busy: true })).not.toContain('请先完成上一项连接')
  })

  it('says why with the home banner sentence and makes resync the main button', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([unwritten], retry)
    expect(markup).toContain('data-testid="guide-key-sync-failure"')
    expect(markup).toContain('Claude Code：密钥写入失败，请点击「重新同步」')
    expect(markup).toContain('>重新同步<')
    expect(buttonClass(markup, 'guide-key-sync-retry')).toContain('xm-btn-primary')
    // 自己去配置那条路还在，只是退成次按钮。
    expect(buttonClass(markup, 'guide-config')).toContain('xm-btn-secondary')
    expect(markup.indexOf('guide-key-sync-retry')).toBeLessThan(markup.indexOf('guide-config'))
  })

  it('keeps configure as the main button when nothing went wrong', () => {
    stubResumedGuide('claude', 'connect')
    const markup = render([guideTool({ configured: false, source: 'none' })], retry)
    expect(markup).not.toContain('data-testid="guide-key-sync-failure"')
    expect(markup).not.toContain('data-testid="guide-key-sync-retry"')
    expect(buttonClass(markup, 'guide-config')).toContain('xm-btn-primary')
  })

  it('still says why but offers no resync when it cannot help or the host has no way to', () => {
    stubResumedGuide('grok', 'connect')
    const notEnabled = guideTool({ id: 'grok', configured: false, source: 'none', keySyncFailure: { text: 'Grok CLI：当前账号尚未开通，如需使用请联系客服', retry: false } })
    const markup = render([notEnabled], retry)
    expect(markup).toContain('Grok CLI：当前账号尚未开通，如需使用请联系客服')
    expect(markup).not.toContain('data-testid="guide-key-sync-retry"')
    expect(buttonClass(markup, 'guide-config')).toContain('xm-btn-primary')
    stubResumedGuide('claude', 'connect')
    const withoutHost = render([unwritten])
    expect(withoutHost).toContain('data-testid="guide-key-sync-failure"')
    expect(withoutHost).not.toContain('data-testid="guide-key-sync-retry"')
  })

  it('leaves a connected tool, a signed-out guide and a key from elsewhere as they were', () => {
    stubResumedGuide('claude', 'connect')
    const failure = { text: 'Claude Code：密钥写入失败，请点击「重新同步」', retry: true }
    // 已连好、只是这一轮没换成新 Key：照旧说已连好，不喊没写进去。
    expect(render([guideTool({ keySyncFailure: failure })], retry)).not.toContain('data-testid="guide-key-sync-failure"')
    expect(render([unwritten], { ...retry, signedIn: false })).not.toContain('data-testid="guide-key-sync-failure"')
    const foreign = render([guideTool({ configured: false, source: 'unknown', keyState: 'otherSite', keySyncFailure: failure })], { ...retry, onSwitchAccount: async () => null, accountName: 'peaker' })
    expect(foreign).not.toContain('data-testid="guide-key-sync-failure"')
    expect(foreign).toContain('data-testid="guide-switch-account"')
  })
})

// yoyo 2026-12-02 真机：点了「安装」以后徽标还是「未安装」、按钮只是变灰，客户看不出已经在装；
// 弹授权窗口前那句不带百分比，引导里一直看不到。
describe('renderer-v2 start guide while a tool is being installed', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('labels the tool row with the same words as the home tool card while installing or updating', () => {
    expect(guideToolStatus(false, null, 'install')).toEqual({ label: '安装中', tone: 'accent' })
    const offer = { knownIssue: true }
    expect(guideToolStatus(true, offer, 'update')).toEqual({ label: '更新中', tone: 'accent' })
  })

  it('keeps the resting labels when nothing is running', () => {
    expect(guideToolStatus(false, null, null)).toEqual({ label: '未安装', tone: 'warn' })
    expect(guideToolStatus(true, { knownIssue: false }, null)).toEqual({ label: '可更新', tone: 'warn' })
    expect(guideToolStatus(true, { knownIssue: true }, null)).toEqual({ label: '有已知问题', tone: 'warn' })
    expect(guideToolStatus(true, null, null)).toEqual({ label: '已安装', tone: 'ok' })
  })

  it('names the current stage even when the job reports no percent', () => {
    stubResumedGuide('codexDesktop', 'prepare')
    const notice = '接下来 Windows 将弹出授权窗口，显示「Windows PowerShell」，这是星芒在调用系统自带的安装工具，请点击「是」继续。'
    const markup = render([guideTool({ id: 'codexDesktop', installed: false, configured: false })], { busy: true, progress: { label: notice } })
    expect(markup).toContain(`data-testid="guide-progress-text">${notice}</p>`)
    expect(markup).not.toContain('data-testid="guide-progress"')
  })

  it('draws the bar with the stage wording once a percent arrives', () => {
    stubResumedGuide('codexDesktop', 'prepare')
    const markup = render([guideTool({ id: 'codexDesktop', installed: false, configured: false })], { busy: true, progress: { label: '正在从国内镜像下载 Codex 桌面端 26.1（35%）', percent: 35 } })
    expect(markup).toContain('data-testid="guide-progress"')
    expect(markup).toContain('正在从国内镜像下载 Codex 桌面端 26.1（35%）')
    expect(markup).not.toContain('data-testid="guide-progress-text"')
  })

  it('shows no stage line while nothing is running', () => {
    stubResumedGuide('codexDesktop', 'prepare')
    const markup = render([guideTool({ id: 'codexDesktop', installed: false, configured: false })], { progress: { label: '正在安装 Codex 桌面端' } })
    expect(markup).not.toContain('data-testid="guide-progress-text"')
    expect(markup).not.toContain('data-testid="guide-install-stepper"')
  })

  it('never treats download progress, failures or guest installs as verified credentials', () => {
    for (const label of ['下载工具 98%', '下载完成', '验证失败', '未知阶段']) {
      const phases = resolveGuideInstallPhases({ activity: 'install', label, percent: 98, installed: true, configured: true })
      expect(phases.slice(2).map(p => p.status)).toEqual(['pending', 'pending'])
    }
    expect(resolveGuideInstallPhases({ activity: 'install', signedIn: true, phase: 'verifying' }).map(p => p.status)).toEqual(['done', 'done', 'active', 'pending'])
    expect(resolveGuideInstallPhases({ activity: 'install', signedIn: true, phase: 'configured' }).map(p => p.status)).toEqual(['done', 'done', 'done', 'active'])
    expect(resolveGuideInstallPhases({ activity: 'install', signedIn: false, label: '安装完成，正在同步账号密钥并刷新状态' }).slice(2).map(p => p.status)).toEqual(['pending', 'pending'])
  })

  it('maps live install progress across the 4 visual onboarding phases', () => {
    expect(resolveGuideInstallPhases({ activity: 'runtime', label: '正在准备运行环境' }).map((p) => p.status)).toEqual(['active', 'pending', 'pending', 'pending'])
    expect(resolveGuideInstallPhases({ activity: 'install', label: '正在从国内镜像下载（35%）', percent: 35 }).map((p) => p.status)).toEqual(['done', 'active', 'pending', 'pending'])
    expect(resolveGuideInstallPhases({ activity: 'install', label: '正在写入星芒账号密钥', percent: 88 }).map((p) => p.status)).toEqual(['done', 'done', 'active', 'pending'])
    expect(resolveGuideInstallPhases({ activity: 'install', label: '正在验通连接并完成就绪检查', percent: 98 }).map((p) => p.status)).toEqual(['done', 'done', 'active', 'pending'])

    stubResumedGuide('codexDesktop', 'prepare')
    const markup = render([guideTool({ id: 'codexDesktop', installed: false, configured: false })], {
      busy: true,
      progress: { label: '正在从国内镜像下载 Codex 桌面端 26.1（35%）', percent: 35 },
    })
    expect(markup).toContain('data-testid="guide-install-stepper"')
    expect(markup).toContain('检查运行环境')
    expect(markup).toContain('下载并安装工具')
    expect(markup).toContain('写入当前账号密钥')
    expect(markup).toContain('刷新工具状态')
    expect(markup).toContain('>35%<')
  })
})
