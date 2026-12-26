import { useRef, useState } from 'react'
import { buildPresetAvatarUrl } from '../../fixtures/preset-avatar'
import { AccountSwitcher } from '../../pages/account/AccountSwitcher'
import type { SavedAccount } from '../../pages/account/types'
import { Popover } from '../../ui/Popover'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

function SwitcherPreview({ context }: { context: PreviewContext }) {
  const anchor = useRef<HTMLElement>(null)
  const [accounts, setAccounts] = useState<ReadonlyArray<SavedAccount>>(() => [
    { id: 'alex', name: 'Alex', email: 'alex@example.com', current: true },
    { id: 'shop', name: '陶小铺', email: 'shop@example.com', avatarUrl: buildPresetAvatarUrl('pink') },
  ])
  return (
    <Popover anchor={anchor} width={328} label="切换账号" fromSidebar="expanded" onClose={context.close}>
      <AccountSwitcher
        accounts={accounts}
        onBack={context.close}
        onSwitch={(id) => setAccounts(accounts.map((account) => ({ ...account, current: account.id === id })))}
        onRemove={(id) => setAccounts(accounts.filter((account) => account.id !== id))}
        onAdd={context.notYet}
      />
    </Popover>
  )
}

export default definePreviewPage({
  id: 'account-switcher',
  place: 'over',
  data: null,
  scenarios: {
    账号5_切换账号: { scene: monday },
  },
  draw: (_, context) => <SwitcherPreview context={context} />,
})
