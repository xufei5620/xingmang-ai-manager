import { useState } from 'react'
import { RequiredUpdateDialog, UpdatingScreen, type RequiredUpdateState } from '../../pages/settings/UpdateDialogs'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

function RequiredUpdatePreview({ context }: { context: PreviewContext }) {
  const [state, setState] = useState<RequiredUpdateState>({ status: 'available' })
  const [updating, setUpdating] = useState(false)
  if (updating) return <UpdatingScreen version="1.0.1" />
  return <RequiredUpdateDialog version="1.0.1" state={state} dark={context.theme === 'dark'} onDownload={() => setState({ status: 'ready' })} onRestart={() => setUpdating(true)} onSupport={context.notYet} />
}

export default definePreviewPage({
  id: 'required-update',
  place: 'over',
  data: null,
  scenarios: {
    设置_版本更新_5必须更新: { scene: monday },
  },
  draw: (_, context) => <RequiredUpdatePreview context={context} />,
})
