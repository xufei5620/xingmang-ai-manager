import supportQr from '../fixtures/support-qr.svg'
import type { DesktopPlatform } from '../app/types'
import type { WindowActions } from '../app/WindowControls'
import { CrashPage } from '../pages/crash/CrashPage'

export interface CrashScenario {
  failedAgain?: boolean
  trial?: boolean
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** 二维码只是示例，正式的由主进程按这个安装包的客服地址生成。重新加载：第一次之后换成又失败的样子，再点一次回到首页。 */
export function CrashPreview({ crash, theme, platform, windowActions, onOpen }: { crash: CrashScenario; theme: 'light' | 'dark'; platform: DesktopPlatform; windowActions: WindowActions; onOpen(scenario: string): void }) {
  async function reload() {
    await wait(900)
    onOpen(crash.failedAgain ? '' : crash.trial ? '界面出错5_试用包_再次失败' : '界面出错2_再次失败')
  }
  return (
    <CrashPage
      platform={platform}
      theme={theme}
      windowActions={windowActions}
      failedAgain={Boolean(crash.failedAgain)}
      canReturnToClassic={Boolean(crash.trial)}
      runningTasks={2}
      supportQrUrl={supportQr}
      onReload={reload}
      onExportReport={async () => '下载'}
      onOpenReportFolder={async () => {}}
      onReturnToClassic={reload}
    />
  )
}
