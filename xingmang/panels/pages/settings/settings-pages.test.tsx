import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { previewLegalDocuments } from '../../fixtures/login'
import { ApiKeysPage } from './ApiKeysPage'
import { ConversationPage } from './ConversationPage'
import { DataPage, PrivacyPage } from './DataPage'
import { DesktopControlPage, type DesktopControlState } from './DesktopControlPage'
import { GeneralPage } from './GeneralPage'
import { appendInstruction } from './InstructionsDialog'
import { describeUpdate, UpdatePage, type UpdateState } from './UpdatePage'
import { KeyboardPage } from './KeyboardPage'
import { NetworkPage } from './NetworkPage'
import { settleAction } from './use-settings-action'

function doNothing() {}

describe('update actions', () => {
  function drawPaused(state: UpdateState, rollbackRecordUnreadable = false) {
    return renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={state} currentVersion="1.0.0" dark={false} releases={[]}
      pausedAfterRollback rollbackRecordUnreadable={rollbackRecordUnreadable}
      installNote="安装时需要确认" downloadAutomatically runningTaskCount={0}
      onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
  }

  it('keeps the manual check available before the updater has a result', () => {
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={{ status: 'idle' }} currentVersion="1.0.0" dark={false} releases={[]}
      downloadAutomatically runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('待检查更新')
    expect(html).toContain('当前版本 1.0.0')
    expect(html).toMatch(/<button\b(?![^>]*disabled)[^>]*>检查更新<\/button>/)
    expect(html).not.toMatch(/最新版本|正在检查|检查更新失败/)
  })

  it('keeps the rollback pause visible even before the first check', () => {
    const html = drawPaused({ status: 'idle' })
    expect(html).toContain('已暂停自动更新')
    expect(html).toContain('检查更新</button>')
    expect(html).not.toMatch(/最新版本|待检查更新|自动下载更新/)
  })

  it('asks the customer to let work finish before restarting instead of promising to preserve running tasks', () => {
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={{ status: 'ready', version: '1.0.1' }} currentVersion="1.0.0" dark={false} releases={[]}
      downloadAutomatically runningTaskCount={1} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('历史对话会保留')
    expect(html).toContain('请先等任务完成')
    expect(html).not.toContain('任务与对话会保留')
    expect(html).toContain('>重启更新</button>')
  })

  it('explains why automatic updates are paused, without hiding the manual check', () => {
    const html = drawPaused({ status: 'current' })
    expect(html).toContain('已暂停自动更新')
    expect(html).toContain('装回旧版')
    expect(html).toContain('当前版本 v1.0.0')
    expect(html).toContain('检查更新</button>')
    expect(html).not.toContain('启动时检查更新')
    expect(html).not.toContain('启动时检查新版本')
    expect(html).not.toMatch(/最新版本|自动下载更新/)
  })

  it('offers no automatic update controls or installation promises while paused', () => {
    for (const unreadable of [false, true]) {
      const html = drawPaused({ status: 'current' }, unreadable)
      expect(html).toContain('您仍可手动更新')
      expect(html).not.toMatch(/role="switch"|自动安装/)
    }
  })

  it('does not claim a rollback when the version history cannot be read', () => {
    const html = drawPaused({ status: 'current' }, true)
    expect(html).toContain('无法确认上次运行的版本')
    expect(html).not.toMatch(/装回旧版|最新版本/)
  })

  it('keeps manual actions, errors and the Mac notice visible without promising a silent install', () => {
    const offer = drawPaused({ status: 'available', version: '1.0.1' })
    expect(offer).toContain('有新版本 v1.0.1')
    expect(offer).toContain('下载更新')
    const ready = drawPaused({ status: 'ready', version: '1.0.1' })
    expect(ready).toContain('更新已下载')
    expect(ready).toContain('1.0.1')
    expect(ready).toContain('重启更新')
    expect(ready).toContain('安装时需要确认')
    expect(ready).not.toMatch(/重启后完成|重启后生效/)
    expect(drawPaused({ status: 'check-failed', message: '网络中断' })).toContain('网络中断')
  })

  it('describes automatic installation as well as downloads', () => {
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={{ status: 'current' }} currentVersion="1.0.0" dark={false} releases={[]}
      downloadAutomatically runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('启动、空闲或退出时自动安装')
  })

  it('keeps manual checks and automatic downloads separate from the startup preference', () => {
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart={false} state={{ status: 'current' }} currentVersion="1.0.0" dark={false} releases={[]}
      downloadAutomatically={false} runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('检查更新</button>')
    expect(html).toContain('aria-label="自动下载更新"')
    expect(html).toContain('aria-checked="false" aria-label="启动时检查新版本"')
    expect(html).not.toContain('星芒启动时会检查更新')
  })

  it('does not call a candidate already downloaded or offer to download it when it is too old', () => {
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={{ status: 'outdated', version: '1.2.0' }}
      currentVersion="1.1.0" dark={false} releases={[]} downloadAutomatically
      runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('低于最低版本要求')
    expect(html).toContain('>检查更新</button>')
    expect(html).not.toMatch(/已下载|可更新|>下载更新<|重新下载|重新安装|重启更新/)
  })

  it('shows the recovery instructions without an ineffective action during a locked handoff', () => {
    const blockedMessage = '系统未能准备好安装包，请完全退出星芒后重新打开。'
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={{ status: 'outdated', version: '1.2.0', blockedMessage }}
      currentVersion="1.1.0" dark={false} releases={[]} installNote="重启提示" downloadAutomatically
      runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('1.2.0')
    expect(html).toContain(blockedMessage)
    expect(html).not.toMatch(/重新检查|>检查更新<|>下载更新<|重新下载|重新安装|重启/)
  })

  it('offers only a fresh check when the downloaded version is too old to install', () => {
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={{ status: 'outdated', version: '1.0.1' }}
      currentVersion="1.0.0" dark={false} releases={[]} installNote="重启提示" downloadAutomatically
      runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('1.0.1')
    expect(html).toContain('低于最低版本要求')
    expect(html).toContain('>检查更新</button>')
    expect(html).not.toMatch(/重启|重新安装|重新下载/)
  })

  it('offers the Windows installer and support without the Mac keychain instructions', () => {
    const state = { status: 'failed', version: '1.0.1', failedStep: 'install', manualInstallOnly: true,
      canOpenDownloadPage: true, message: '本机的安全设置不允许自动安装。' } as const
    const html = renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={state} currentVersion="1.0.0" dark={false} releases={[]}
      downloadAutomatically runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing}
      onOpenDownloadPage={doNothing} onSupport={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain(state.message)
    expect(html).toMatch(/<button\b(?![^>]*disabled)[^>]*>打开下载页<\/button>/)
    expect(html).toMatch(/<button\b(?![^>]*disabled)[^>]*>联系客服<\/button>/)
    expect(html).not.toMatch(/钥匙串|Mac|重新安装|重新下载|重启更新/)
  })

  it('shows the keychain instructions for the Mac installer only', () => {
    const message = '请下载新的安装包，退出星芒后盖上去，登录和作品都在。'
    const failed = { status: 'failed', version: '1.0.1', failedStep: 'install', manualInstallOnly: true, message } as const
    function draw(state: UpdateState) {
      return renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={state} currentVersion="1.0.0" dark={false} releases={[]}
        downloadAutomatically runningTaskCount={0} onCheck={doNothing} onDownload={doNothing}
        isMac onOpenDownloadPage={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    }
    const html = draw({ ...failed, canOpenDownloadPage: true })
    expect(html).toContain(message)
    expect(html).toMatch(/首次打开新版.*钥匙串.*拒绝.*重新登录/)
    expect(html).toMatch(/<button\b(?![^>]*disabled)[^>]*>打开下载页<\/button>/)
    expect(html).not.toMatch(/联系客服|重新安装|重新下载|重启更新/)
    expect(draw({ ...failed, message: '请手动安装。' })).not.toContain('打开下载页')
    expect(draw({ status: 'ready', version: '1.0.1' })).not.toMatch(/打开下载页|盖上去|首次打开新版/)
  })

  it.each(['install', 'download'] as const)('hides the %s retry only for manual installation', step => {
    function draw(manualInstallOnly: boolean) {
      const state = {
        status: 'failed' as const, version: '1.0.1', message: '请联系客服获取新版本安装包。', manualInstallOnly,
        failedStep: step === 'install' ? 'install' as const : undefined,
      }
      return renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={state} currentVersion="1.0.0" dark={false} releases={[]}
        downloadAutomatically runningTaskCount={0} onCancelDownload={doNothing} onCheck={doNothing}
        onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    }
    const html = draw(true)
    expect(html).toContain('请联系客服获取新版本安装包。')
    expect(html).toContain('更新内容')
    expect(html).not.toMatch(/重新安装|重新下载/)
    expect(draw(false)).toContain(step === 'install' ? '重新安装' : '重新下载')
  })
})

async function succeed() {
  return { ok: true } as const
}

function drawKeys(change: { keys: ReadonlyArray<{ id: string; name: string; tail: string; usedLabel?: string; enabled: boolean }> | null; loadFailure?: string }): string {
  return renderToStaticMarkup(<ApiKeysPage {...change} onReload={doNothing} onCreate={async () => ({ ok: false, message: '' })} modelScopes={null} onEnable={succeed} onDisable={succeed} onDelete={succeed} onReveal={async () => ({ ok: false, message: '' })} onCopySecret={succeed} onCopyAddress={succeed} onTest={async () => ({ ok: false, message: '' })} />)
}

function drawControl(state: DesktopControlState): string {
  return renderToStaticMarkup(<DesktopControlPage state={state} dark={false} provider="deepseek" allowedApps={[]} addableApps={[]} pauseOnInput onEnable={doNothing} onDisable={doNothing} onCancelDownload={doNothing} onRestartNormally={doNothing} onOpenPermission={doNothing} onAppPermissionChange={doNothing} onAddApp={doNothing} onRemoveApp={doNothing} onPauseOnInputChange={doNothing} />)
}

const preferences = { launchAtLogin: true, closeBehavior: 'ask', checkEnvironmentOnStart: true, desktopNotifications: false, notifyTaskAttention: true, notifyTaskInterrupted: true, notifyLowBalance: true, notifyHighSpend: true, notifyInstallResults: true, notifyAnnouncements: true } as const

it('offers separate balance and spending switches only while desktop notifications are on', () => {
  const draw = (desktopNotifications: boolean) => renderToStaticMarkup(<GeneralPage platform="windows" preferences={{ ...preferences, desktopNotifications, notifyLowBalance: false }} onChange={doNothing} />)
  expect(draw(false)).not.toContain('花费突然变多')
  const shown = draw(true)
  expect(shown).toContain('aria-label="余额不足"')
  expect(shown).toContain('aria-label="花费突然变多"')
})

it('distinguishes partially enabled notification groups from disabled switches', () => {
  const html = renderToStaticMarkup(<GeneralPage platform="windows" preferences={{ ...preferences, desktopNotifications: true, notifyTaskAttention: false }}
    partialNotifications={['notifyTaskAttention']} onChange={doNothing} />)
  expect(html).toContain('部分开启')
  expect(html).toContain('全部开启')
  expect(html).toContain('全部关闭')
  expect(html).not.toContain('aria-label="任务完成或需要确认"')
  expect(html).toContain('aria-label="余额不足"')
  expect(html).toContain('aria-label="任务中断"')
})

function drawWork(unavailable: string[] = []): string {
  return renderToStaticMarkup(<ConversationPage providers={[]} defaultCandidateIds={[]} defaultProviderId="" selections={{}}
    work={{ folderLabel: '示例项目', instructions: '', claudeWritesInsideProject: false, omitAiSignature: false, autoUpdateTools: false }} unavailable={unavailable}
    onDefaultProviderChange={doNothing} onSelectionChange={doNothing} onWorkChange={doNothing} onPickFolder={doNothing}
    onInstructionsDraftChange={doNothing} onSaveInstructions={succeed} />)
}

function drawData(change: Partial<Parameters<typeof DataPage>[0]> = {}): string {
  return renderToStaticMarkup(<DataPage storage={null} backups={[]} backupLimit={30} sendErrorReports={false} shareUsageStatistics={false} {...change} onCleanUp={succeed} onPrivacyChange={doNothing} onOpenLogs={doNothing} backupHandlers={{ onRestore: succeed, onBackUpNow: succeed }} />)
}

describe('settings pages', () => {
  it.each([
    [true, true, '两项均已开启'],
    [true, false, '仅开启了自动发送错误报告'],
    [false, true, '仅开启了匿名使用统计'],
    [false, false, '两项均已关闭'],
  ] as const)('distinguishes each privacy switch from the shared problem details when errors=%s and usage=%s', (sendErrorReports, shareUsageStatistics, status) => {
    const html = drawData({ sendErrorReports, shareUsageStatistics })
    expect(html).toContain(`role="status">${status}</span>`)
    expect(html).toContain('星芒崩溃或卡顿时发送错误报告。关闭后不再发送这类报告。')
    expect(html).toContain('每天发送匿名统计，包括星芒版本、系统、已安装的工具、安装和更新结果、卡顿次数等。关闭后不再发送这些统计。')
    expect(html).toContain('两项都打开时，星芒才会在出错时自动发送问题编号和检查结果')
    expect(html).toContain('要停止发送所有错误报告和匿名使用统计，请同时关闭以上两项。')
    expect(html).toContain('不含对话、文件、账号和 API Key')
    expect(html).not.toMatch(/关闭任意一项即可停止|问题自动上报已关闭/)
    expect(html.match(/role="switch"/g)).toHaveLength(2)
  })

  it('does not treat an unavailable usage preference as a working on switch', () => {
    const html = drawData({ sendErrorReports: true, shareUsageStatistics: true, usageUnavailable: true })
    expect(html).toContain('暂时读不到匿名使用统计设置')
    expect(html).not.toContain('aria-label="匿名使用统计"')
    expect(html).toContain('aria-label="自动发送错误报告"')
    expect(html).toContain('不含对话、文件、账号和 API Key')
  })

  it('never shows a fallback value as a readable error reporting preference', () => {
    for (const usageUnavailable of [false, true]) {
      const html = drawData({ reportsUnavailable: true, usageUnavailable, sendErrorReports: false, shareUsageStatistics: true })
      expect(html).not.toContain('aria-label="自动发送错误报告"')
      expect(html.includes('aria-label="匿名使用统计"')).toBe(!usageUnavailable)
      expect(html).toContain('暂时读不到')
      expect(html).toContain('设置恢复前不会发送问题编号和检查结果。')
      expect(html).toContain('不含对话、文件、账号和 API Key')
      expect(html).not.toMatch(/两项均已|仅开启了/)
    }
  })

  it.each(['sendErrorReports', 'shareUsageStatistics'] as const)('waits for confirmation before saying reporting is off while saving %s', (key) => {
    const html = drawData({ savingPrivacy: [key] })
    expect(html).toContain('正在保存隐私设置')
    expect(html).not.toMatch(/两项均已|仅开启了/)
  })

  it('shows the progress of a readable switch even if the other one is unavailable', () => {
    const html = drawData({ usageUnavailable: true, savingPrivacy: ['sendErrorReports'] })
    expect(html).toContain('正在保存')
    expect(html).toContain('暂时读不到匿名使用统计设置')
    expect(html).toContain('设置恢复前不会发送问题编号和检查结果。')
  })

  it('keeps logs and available legal documents on the privacy page without a license row', () => {
    const html = drawData({ legalDocuments: previewLegalDocuments })
    expect(html).toContain('查看运行日志')
    expect(html).toContain('查看用户协议和隐私政策')
    expect(html).not.toContain('开源许可')
    expect(drawData()).not.toContain('查看用户协议和隐私政策')
  })

  it('explains the separate signed-in version report even with both switches off or unreadable', () => {
    const signedOut = renderToStaticMarkup(<PrivacyPage sendErrorReports={false} shareUsageStatistics={false} onPrivacyChange={doNothing} onOpenPolicy={doNothing} />)
    for (const html of [drawData(), drawData({ reportsUnavailable: true, usageUnavailable: true }), signedOut]) {
      expect(html).toContain('登录后')
      expect(html).toContain('每天')
      expect(html).toContain('账号所属服务、账号编号、星芒版本、操作系统和芯片架构')
      expect(html).toContain('不受这两个开关影响')
      expect(html).toContain('切换账号或升级后')
    }
    expect(signedOut).toContain('查看隐私政策')
    expect(signedOut).not.toContain('工具配置备份')
  })

  it('keeps the policy available when the diagnostics service cannot open the agreement', () => {
    const html = drawData({ onOpenPolicy: doNothing })
    expect(html).toContain('查看隐私政策')
    expect(html).not.toContain('查看用户协议')
  })

  it('limits the signature preference to the managed and built-in Claude tools', () => {
    expect(drawWork()).toContain('仅对星芒配置的 Claude Code 和星芒内的 Claude Code 对话生效')
    expect(drawWork(['omitAiSignature'])).not.toContain('不添加 AI 署名')
  })

  it('separates a pending route choice from automatic failover and names the affected downloads', () => {
    function network(pending: boolean) {
      return renderToStaticMarkup(<NetworkPage preferences={{ route: 'route-2', remindRestart: true, downloadSource: 'domestic' }} routePending={pending} onChange={doNothing} />)
    }
    const html = network(true)
    expect(html).toContain('仍用原线路')
    expect(html).toContain('重启星芒后生效')
    expect(html).toContain('自动切换线路')
    expect(html).toMatch(/命令行工具.*DeepSeek.*Node.js.*Git/)
    expect(html).toContain('不影响星芒更新、桌面应用和 Python')
    expect(network(false)).not.toContain('仍用原线路')
  })

  it('distinguishes the command line and plugin folder from home chat and coding projects', () => {
    const html = drawWork()
    expect(html).toContain('示例项目')
    expect(html).toContain('命令行工具和插件')
    expect(html).toContain('首页对话和智能编程需单独选择')
  })

  it('tells reading, failed and empty apart in the key list', () => {
    expect(drawKeys({ keys: null })).toContain('正在读取')
    expect(drawKeys({ keys: [] })).toContain('暂无 API Key')
    const failed = drawKeys({ keys: null, loadFailure: '网络中断' })
    expect(failed).toContain('网络中断')
    expect(failed).toContain('重新读取')
    expect(failed).not.toContain('加载失败')
    expect(failed).not.toContain('暂无 API Key')
  })

  it('says which shortcuts are fixed and which one can be changed', () => {
    const voice = { enabled: true, shortcut: null, microphoneAllowed: true, pack: { status: 'missing' }, onVoiceEnabledChange: doNothing, onSaveShortcut: succeed, onClearShortcut: doNothing, onMicrophoneSettings: doNothing, onDownloadPack: doNothing, onCancelPackDownload: doNothing, onRemovePack: doNothing } as const
    const fixed = renderToStaticMarkup(<KeyboardPage platform="windows" />)
    expect(fixed).toContain('暂不支持修改')
    expect(fixed).not.toContain('可修改')
    const [shortcuts, spoken] = renderToStaticMarkup(<KeyboardPage platform="windows" voice={voice} />).split('语音输入</h2>')
    expect(shortcuts).toContain('暂不支持修改')
    expect(spoken).toContain('可修改')
  })

  it('cannot turn desktop control on while running as administrator or without permission', () => {
    for (const state of [{ status: 'elevated' }, { status: 'needs-permission', accessibility: true, screenRecording: false }] as const) expect(drawControl(state)).not.toContain('启用</button>')
    expect(drawControl({ status: 'off' })).toContain('启用</button>')
  })

  it('names the background choice the way each system does', () => {
    expect(renderToStaticMarkup(<GeneralPage platform="windows" preferences={preferences} onChange={doNothing} />)).toContain('最小化到托盘')
    const mac = renderToStaticMarkup(<GeneralPage platform="macos" preferences={preferences} onChange={doNothing} />)
    expect(mac).toContain('收到菜单栏')
    expect(mac).not.toContain('托盘')
  })

  it('hides the single notifications while all of them are off', () => {
    expect(renderToStaticMarkup(<GeneralPage platform="windows" preferences={preferences} onChange={doNothing} />)).not.toContain('余额不足')
    expect(renderToStaticMarkup(<GeneralPage platform="windows" preferences={{ ...preferences, desktopNotifications: true }} onChange={doNothing} />)).toContain('余额不足')
  })

  it('does not call a failed check up to date', () => {
    expect(describeUpdate({ status: 'check-failed', message: '网络中断' }, '1.0.0')).toEqual({ title: '检查更新失败', detail: '网络中断', failed: true })
    expect(describeUpdate({ status: 'current' }, '1.0.0').title).toBe('已是最新版本')
    expect(describeUpdate({ status: 'failed', version: '1.0.1', message: '安装未完成', failedStep: 'install' }, '1.0.0').title).toBe('安装失败')
    expect(describeUpdate({ status: 'failed', version: '1.0.1', message: '网络中断' }, '1.0.0').title).toBe('下载失败')
  })
})

describe('custom instructions', () => {
  it('accepts suggestions up to two thousand Unicode characters including the separator', () => {
    const previousLimit = '字'.repeat(1498)
    expect(appendInstruction(previousLimit, '代码附带注释')).toBe(previousLimit + '；代码附带注释')
    const draft = '字'.repeat(1998)
    expect(appendInstruction(draft, '🌟')).toBe(draft + '；🌟')
    expect(appendInstruction(draft, '🌟好')).toBe(draft)
  })

  it('joins sentences with one separator and leaves the text alone when it would not fit', () => {
    expect(appendInstruction('', '使用中文回答')).toBe('使用中文回答')
    expect(appendInstruction('使用中文回答。', '代码附带注释')).toBe('使用中文回答；代码附带注释')
    const full = '字'.repeat(1998)
    expect(appendInstruction(full, '代码附带注释')).toBe(full)
  })
})

describe('settings action', () => {
  it('never shows the original error text', async () => {
    const result = await settleAction(async () => {
      throw new Error('ENOENT: C:\\Users\\someone\\key.json')
    })
    expect(result).toEqual({ ok: false, message: '操作未完成，请稍后重试' })
  })
})
