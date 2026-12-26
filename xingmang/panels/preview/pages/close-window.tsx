import { CloseWindowDialog } from '../../pages/settings/CloseWindowDialog'
import { definePreviewPage } from '../preview-page'
import { monday } from '../sample-scenes'

export default definePreviewPage({
  id: 'close-window',
  place: 'over',
  data: null,
  scenarios: {
    关闭窗口: { scene: monday },
  },
  draw: (_, { platform, close }) => <CloseWindowDialog platform={platform} runningTaskCount={1} onConfirm={close} onClose={close} />,
})
