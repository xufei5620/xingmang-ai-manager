import { succeed } from '../../fixtures/settings-sample'
import { SignOutDialog } from '../../pages/account/SignOutDialog'
import { definePreviewPage } from '../preview-page'
import { monday } from '../sample-scenes'

export default definePreviewPage({
  id: 'sign-out',
  place: 'over',
  data: null,
  scenarios: {
    账号6_退出登录: { scene: monday },
  },
  draw: (_, { close }) => <SignOutDialog name="Alex" runningTaskCount={1} onSignOut={succeed} onClose={close} />,
})
