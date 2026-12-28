import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ApiKeysPage } from './ApiKeysPage'
import { DataPage, type DataDialog } from './DataPage'
import { DesktopControlPage, type DesktopControlState } from './DesktopControlPage'
import { GeneralPage } from './GeneralPage'
import { appendInstruction } from './InstructionsDialog'
import { describeUpdate, UpdatePage } from './UpdatePage'
import { KeyboardPage } from './KeyboardPage'
import { settleAction } from './use-settings-action'

function doNothing() {}

describe('update actions', () => {
  it('does not call a candidate already downloaded or offer to download it when it is too old', () => {
    const html = renderToStaticMarkup(<UpdatePage state={{ status: 'outdated', version: '1.2.0' }}
      currentVersion="1.1.0" dark={false} releases={[]} checkOnStart downloadAutomatically
      runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('低于最低版本要求')
    expect(html).toContain('>重新检查</button>')
    expect(html).not.toMatch(/已下载|可更新|>下载更新<|重新下载|重新安装|重启更新/)
  })

  it('shows the recovery instructions without an ineffective action during a locked handoff', () => {
    const blockedMessage = '系统未能准备好安装包，请完全退出星芒后重新打开。'
    const html = renderToStaticMarkup(<UpdatePage state={{ status: 'outdated', version: '1.2.0', blockedMessage }}
      currentVersion="1.1.0" dark={false} releases={[]} installNote="重启提示" checkOnStart downloadAutomatically
      runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('1.2.0')
    expect(html).toContain(blockedMessage)
    expect(html).not.toMatch(/重新检查|>检查更新<|>下载更新<|重新下载|重新安装|重启/)
  })

  it('offers only a fresh check when the downloaded version is too old to install', () => {
    const html = renderToStaticMarkup(<UpdatePage state={{ status: 'outdated', version: '1.0.1' }}
      currentVersion="1.0.0" dark={false} releases={[]} installNote="重启提示" checkOnStart downloadAutomatically
      runningTaskCount={0} onCheck={doNothing} onDownload={doNothing} onRestart={doNothing} onPreferencesChange={doNothing} />)
    expect(html).toContain('1.0.1')
    expect(html).toContain('低于最低版本要求')
    expect(html).toContain('重新检查')
    expect(html).not.toMatch(/重启|重新安装|重新下载/)
  })

  it.each(['install', 'download'] as const)('hides the %s retry only for manual installation', step => {
    function draw(manualInstallOnly: boolean) {
      const state = {
        status: 'failed' as const, version: '1.0.1', message: '请联系客服获取新版本安装包。', manualInstallOnly,
        failedStep: step === 'install' ? 'install' as const : undefined,
      }
      return renderToStaticMarkup(<UpdatePage state={state} currentVersion="1.0.0" dark={false} releases={[]}
        checkOnStart downloadAutomatically runningTaskCount={0} onCancelDownload={doNothing} onCheck={doNothing}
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

const preferences = { launchAtLogin: true, closeBehavior: 'ask', checkEnvironmentOnStart: true, desktopNotifications: false, notifyTaskAttention: true, notifyTaskInterrupted: true, notifyLowBalance: true, notifyInstallResults: true, notifyAnnouncements: true } as const

function drawData(change: { onReadLicenses?: () => Promise<{ ok: true; text: string }>; initialDialog?: DataDialog }): string {
  return renderToStaticMarkup(<DataPage {...change} storage={null} backups={[]} backupLimit={30} sendErrorReports={false} shareUsageStatistics={false} onCleanUp={succeed} onPrivacyChange={doNothing} onOpenLogs={doNothing} backupHandlers={{ onRestore: succeed, onBackUpNow: succeed }} />)
}

describe('settings pages', () => {
  it('offers the open source licenses only when they can be read, and never through a dead dialog', () => {
    expect(drawData({ initialDialog: 'licenses' })).not.toContain('开源许可')
    expect(drawData({ onReadLicenses: async () => ({ ok: true, text: '' }) })).toContain('查看开源许可')
  })

  it('tells reading, failed and empty apart in the key list', () => {
    expect(drawKeys({ keys: null })).toContain('正在读取')
    expect(drawKeys({ keys: [] })).toContain('暂无 API Key')
    const failed = drawKeys({ keys: null, loadFailure: '网络中断' })
    expect(failed).toContain('加载失败')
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
  it('joins sentences with one separator and leaves the text alone when it would not fit', () => {
    expect(appendInstruction('', '使用中文回答')).toBe('使用中文回答')
    expect(appendInstruction('使用中文回答。', '代码附带注释')).toBe('使用中文回答；代码附带注释')
    const full = '字'.repeat(1498)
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
