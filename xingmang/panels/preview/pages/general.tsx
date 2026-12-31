import { useState } from 'react'
import { GeneralPage, type CloseBehavior } from '../../pages/settings/GeneralPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

function GeneralPreview({ context }: { context: PreviewContext }) {
  const [general, setGeneral] = useState({ launchAtLogin: true, closeBehavior: 'background' as CloseBehavior, checkEnvironmentOnStart: true, desktopNotifications: true, notifyTaskAttention: true, notifyTaskInterrupted: true, notifyLowBalance: true, notifyHighSpend: true, notifyInstallResults: true, notifyAnnouncements: true })
  return <GeneralPage platform={context.platform} preferences={general} onChange={(change) => setGeneral({ ...general, ...change })} />
}

export default definePreviewPage({
  id: 'general',
  place: 'settings',
  data: {},
  scenarios: {
    设置_通用设置: { scene: monday },
  },
  draw: (_, context) => <GeneralPreview context={context} />,
})
