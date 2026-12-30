import { useState } from 'react'
import { succeed } from '../../fixtures/settings-sample'
import { useSteps, type Step } from '../../fixtures/settings-steps'
import { UpdatePage, type UpdateState } from '../../pages/settings/UpdatePage'
import { UpdatingScreen } from '../../pages/settings/UpdateDialogs'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

const releases = [
  { version: '1.0.1', dateLabel: '12 月 23 日', changes: ['新增首页背景随时间、天气与节日变化', '新增用量明细按对话汇总', '修复部分网络下登录超时'] },
  { version: '1.0.0', dateLabel: '12 月 22 日', changes: ['星芒 AI 全新发布', '支持与各家 AI 直接对话', '新增智能编程、无限画布与应用中心'] },
  { version: '0.2.28', dateLabel: '12 月 20 日', changes: ['用量记录显示扣费来源', '修复安装过程中断后无法继续'] },
]

interface UpdatesScene {
  update?: UpdateState
  updating?: boolean
  runningTasks?: number
  steps?: ReadonlyArray<Step>
}

function UpdatesPreview({ data, context }: { data: UpdatesScene; context: PreviewContext }) {
  const [update, setUpdate] = useState<UpdateState>(data.update ?? { status: 'available', version: '1.0.1' })
  const [updatePreferences, setUpdatePreferences] = useState({ checkUpdatesOnStart: true, downloadAutomatically: true })
  const [updating, setUpdating] = useState(data.updating ?? false)
  useSteps(data.steps)
  return (
    <>
      <UpdatePage
        state={update}
        currentVersion="1.0.0"
        dark={context.theme === 'dark'}
        releases={releases}
        {...updatePreferences}
        runningTaskCount={data.runningTasks ?? 0}
        uninstall={{ dataSizeLabel: '1.7 GB', toolsSizeLabel: '1.6 GB', onUninstall: succeed }}
        onPreferencesChange={(change) => setUpdatePreferences((current) => ({ ...current, ...change }))}
        onCheck={() => setUpdate({ status: 'available', version: '1.0.1' })}
        onDownload={() => setUpdate({ status: 'ready', version: '1.0.1' })}
        onCancelDownload={() => setUpdate({ status: 'available', version: '1.0.1' })}
        onRestart={() => setUpdating(true)}
        onRestartAfterTasks={() => context.notify({ text: '任务完成后自动更新' })}
      />
      {updating && <UpdatingScreen version="1.0.1" />}
    </>
  )
}

export default definePreviewPage<UpdatesScene>({
  id: 'updates',
  place: 'settings',
  data: {},
  scenarios: {
    设置_版本更新: { scene: monday },
    设置_版本更新_1下载中: { scene: monday, data: { update: { status: 'downloading', version: '1.0.1', percent: 46, progressLabel: '86 / 186 MB' } } },
    设置_版本更新_2重启确认: { scene: monday, data: { update: { status: 'ready', version: '1.0.1' }, runningTasks: 1, steps: [{ click: '重启更新' }] } },
    设置_版本更新_3正在更新: { scene: monday, data: { updating: true } },
    设置_版本更新_4下载失败: { scene: monday, data: { update: { status: 'failed', version: '1.0.1', message: '网络中断，已下载的部分会保留' } } },
    设置_版本更新_6更新内容: { scene: monday, data: { steps: [{ click: '更新内容' }] } },
    设置_版本更新_卸载: { scene: monday, data: { steps: [{ click: '卸载星芒 AI' }] } },
  },
  draw: (data, context) => <UpdatesPreview data={data} context={context} />,
})
