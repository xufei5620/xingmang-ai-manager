import { useState } from 'react'
import dingtalkIcon from '../../fixtures/app-icons/dingtalk.svg'
import chromeIcon from '../../fixtures/app-icons/googlechrome.svg'
import wecomIcon from '../../fixtures/app-icons/wecom.svg'
import { useSteps, type Step } from '../../fixtures/settings-steps'
import { DesktopControlPage, type AllowedApp, type ControlledApp, type DesktopControlState } from '../../pages/settings/DesktopControlPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

const mondayNight = { ...monday, time: 'night' } as const

const addableApps: ReadonlyArray<ControlledApp> = [
  { id: 'sheet', name: '表格软件', icon: 'table-2' },
  { id: 'dingtalk', name: '钉钉', iconUrl: dingtalkIcon },
  { id: 'map', name: '地图', icon: 'map' },
  { id: 'music', name: '音乐', icon: 'music' },
]
const initialApps: ReadonlyArray<AllowedApp> = [
  { id: 'stock', name: '进销存', icon: 'boxes', always: false },
  { id: 'chrome', name: '谷歌浏览器', iconUrl: chromeIcon, always: true },
  { id: 'wecom', name: '企业微信', iconUrl: wecomIcon, always: false },
]

interface DesktopControlScene {
  control: DesktopControlState
  steps?: ReadonlyArray<Step>
}

function DesktopControlPreview({ data, context }: { data: DesktopControlScene; context: PreviewContext }) {
  const [control, setControl] = useState(data.control)
  const [allowed, setAllowed] = useState(initialApps)
  const [pauseOnInput, setPauseOnInput] = useState(true)
  useSteps(data.steps)
  return (
    <DesktopControlPage
      state={control}
      dark={context.theme === 'dark'}
      provider="deepseek"
      allowedApps={allowed}
      addableApps={addableApps}
      pauseOnInput={pauseOnInput}
      onEnable={() => setControl({ status: 'on' })}
      onDisable={() => setControl({ status: 'off' })}
      onCancelDownload={() => setControl({ status: 'off' })}
      onRestartNormally={context.notYet}
      onOpenPermission={context.notYet}
      onAppPermissionChange={(id, always) => setAllowed(allowed.map((app) => app.id === id ? { ...app, always } : app))}
      onAddApp={(id) => setAllowed([...allowed, ...addableApps.filter((app) => app.id === id).map((app) => ({ ...app, always: false }))])}
      onRemoveApp={(id) => setAllowed(allowed.filter((app) => app.id !== id))}
      onPauseOnInputChange={setPauseOnInput}
    />
  )
}

export default definePreviewPage<DesktopControlScene>({
  id: 'desktop-control',
  place: 'settings',
  data: { control: { status: 'on' } },
  scenarios: {
    设置_电脑操控_1未启用: { scene: monday, data: { control: { status: 'off' } } },
    设置_电脑操控_2下载组件: { scene: monday, data: { control: { status: 'downloading', percent: 46, sizeLabel: '18 MB' } } },
    设置_电脑操控_3下载失败: { scene: monday, data: { control: { status: 'download-failed' } } },
    设置_电脑操控_4Mac授权: { scene: monday, data: { control: { status: 'needs-permission', accessibility: true, screenRecording: false } } },
    设置_电脑操控_5管理员身份: { scene: monday, data: { control: { status: 'elevated' } } },
    设置_电脑操控_6已启用: { scene: monday },
    设置_电脑操控_7添加应用: { scene: monday, data: { control: { status: 'on' }, steps: [{ click: '添加应用' }] } },
    设置_电脑操控_深色: { theme: 'dark', scene: mondayNight },
  },
  draw: (data, context) => <DesktopControlPreview data={data} context={context} />,
})
