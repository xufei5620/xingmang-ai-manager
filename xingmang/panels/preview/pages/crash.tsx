import supportQr from '../../fixtures/support-qr.svg'
import { CrashPage } from '../../pages/crash/CrashPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

interface CrashSample {
  failedAgain?: boolean
  trial?: boolean
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** 二维码只是示例，正式的由主进程按这个安装包的客服地址生成。重新加载：第一次之后换成又失败的样子，再点一次回到首页。 */
function CrashPreview({ sample, context }: { sample: CrashSample; context: PreviewContext }) {
  async function reload() {
    await wait(900)
    context.restart(sample.failedAgain ? '' : sample.trial ? '界面出错5_试用包_再次失败' : '界面出错2_再次失败')
  }
  return (
    <CrashPage
      platform={context.platform}
      theme={context.theme}
      windowActions={context.windowActions}
      failedAgain={Boolean(sample.failedAgain)}
      canReturnToClassic={Boolean(sample.trial)}
      runningTasks={2}
      supportQrUrl={supportQr}
      onReload={reload}
      onExportReport={async () => '下载'}
      onOpenReportFolder={async () => {}}
      onReturnToClassic={reload}
    />
  )
}

export default definePreviewPage<CrashSample>({
  id: 'crash',
  place: 'window',
  data: {},
  scenarios: {
    界面出错1_加载失败: {},
    界面出错2_再次失败: { data: { failedAgain: true } },
    界面出错3_报告已保存: { open: '导出诊断报告', data: { failedAgain: true } },
    界面出错4_试用包: { data: { trial: true } },
    界面出错5_试用包_再次失败: { data: { trial: true, failedAgain: true } },
    界面出错6_试用包_确认切换: { open: '切回经典界面', data: { trial: true } },
    界面出错_深色: { theme: 'dark', data: { failedAgain: true } },
  },
  draw: (sample, context) => <CrashPreview sample={sample} context={context} />,
})
