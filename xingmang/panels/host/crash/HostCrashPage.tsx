import { useEffect, useState } from 'react'
import type { UiResult } from '../../../core/index'
import type { DesktopPlatform } from '../../app/types'
import { CrashPage } from '../../pages/crash/CrashPage'
import type { UiRecoveryInfo, XingmangUiBridgeApi } from '../bridge'

/** 二维码和任务数问不到也要尽快把页面画出来。 */
const infoTimeoutMs = 1500
const platforms: ReadonlyArray<DesktopPlatform> = ['windows', 'macos', 'linux']

export interface CrashAddress {
  readonly platform: DesktopPlatform
  readonly theme: 'light' | 'dark' | undefined
  readonly largeText: boolean
  readonly highContrast: boolean
  readonly reducedMotion: boolean
  readonly failedAgain: boolean
  readonly canReturnToClassic: boolean
}

export function readCrashAddress(search: string): CrashAddress {
  const query = new URLSearchParams(search)
  const theme = query.get('theme')
  return {
    platform: platforms.find((id) => id === query.get('platform')) ?? 'windows',
    theme: theme === 'light' || theme === 'dark' ? theme : undefined,
    largeText: query.get('largeText') === '1',
    highContrast: query.get('hc') === '1',
    reducedMotion: query.get('reducedMotion') === '1',
    failedAgain: query.get('again') === '1',
    canReturnToClassic: query.get('classic') === '1',
  }
}

async function unwrap<T>(result: Promise<UiResult<T, string>> | undefined): Promise<T> {
  const settled = await result
  if (!settled?.ok) throw new Error('主进程没有办成')
  return settled.data
}

export async function readRecoveryInfo(bridge: XingmangUiBridgeApi | undefined, wait: (done: () => void) => void): Promise<UiRecoveryInfo> {
  const late = new Promise<UiRecoveryInfo>((resolve) => wait(() => resolve({})))
  return Promise.race([unwrap(bridge?.recovery.getInfo()).catch(() => ({})), late])
}

/** 主界面坏了才打开，所以只用地址里带的几样和 recovery、window 两组通道，不碰账号、对话那一套。 */
export function HostCrashPage({ address }: { address: CrashAddress }) {
  const bridge = window.xingmangUi
  const [info, setInfo] = useState<UiRecoveryInfo>()
  const [maximized, setMaximized] = useState(false)
  const theme = address.theme ?? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')

  useEffect(() => {
    let current = true
    void readRecoveryInfo(bridge, (done) => { setTimeout(done, infoTimeoutMs) }).then((next) => { if (current) setInfo(next) })
    void bridge?.window.getState().then((result) => { if (current && result.ok) setMaximized(result.data.maximized) }, () => undefined)
    const unsubscribe = bridge?.window.subscribe((event) => { if (event.type === 'state-changed') setMaximized(event.state.maximized) })
    return () => { current = false; unsubscribe?.() }
  }, [bridge])

  // 从托盘叫回来时主进程等着这一声；不说的话它当成没加载出来，每次点回窗口都会重来一遍。
  useEffect(() => {
    if (info) void bridge?.window.reportReady({ busy: false, work: [] }).catch(() => undefined)
  }, [bridge, info])

  // 有没有二维码决定一开始停在哪一步，要先问到再画。
  if (!info) return <div className="xm-app" data-theme={theme} />
  return (
    <CrashPage
      {...info}
      platform={address.platform}
      theme={theme}
      failedAgain={address.failedAgain}
      canReturnToClassic={address.canReturnToClassic}
      maximized={maximized}
      windowActions={{
        minimize: () => void bridge?.window.minimize(),
        toggleMaximize: () => void bridge?.window.toggleMaximize(),
        close: () => void bridge?.window.close(),
      }}
      onReload={async () => { await unwrap(bridge?.recovery.reload()) }}
      onExportReport={async () => (await unwrap(bridge?.recovery.exportReport())).folderName ?? undefined}
      onOpenReportFolder={async () => { await unwrap(bridge?.recovery.openReportFolder()) }}
      onReturnToClassic={async () => { await unwrap(bridge?.recovery.returnToClassic()) }}
    />
  )
}
