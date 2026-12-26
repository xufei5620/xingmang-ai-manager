import { CrashPreview, type CrashScenario } from '../CrashPreview'
import { definePreviewPage } from '../preview-page'

/** 换到另一张画面。这一页没有左侧栏，也没有别的路可以走，直接换地址。 */
function openScenario(scenario: string) {
  const parameters = new URLSearchParams(window.location.search)
  parameters.set('scenario', scenario)
  window.location.search = parameters.toString()
}

export default definePreviewPage<CrashScenario>({
  id: 'crash',
  place: 'window',
  data: {},
  scenarios: {
    界面出错1_加载失败: {},
    界面出错2_再次失败: { data: { failedAgain: true } },
    界面出错3_报告已保存: { data: { failedAgain: true }, open: '导出诊断报告' },
    界面出错4_试用包: { data: { trial: true } },
    界面出错5_试用包_再次失败: { data: { trial: true, failedAgain: true } },
    界面出错6_试用包_确认切换: { data: { trial: true }, open: '切回经典界面' },
    界面出错_深色: { theme: 'dark', data: { failedAgain: true } },
  },
  draw: (crash, { theme, platform, windowActions }) => (
    <CrashPreview crash={crash} theme={theme} platform={platform} windowActions={windowActions} onOpen={openScenario} />
  ),
})
