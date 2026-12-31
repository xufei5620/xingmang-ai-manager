import { useEffect, useState } from 'react'
import type { CloseWindowDomainService, UiCloseChoice, UiCloseWindowEvent } from '../../../../core/close-window-contract'
import type { DesktopPlatform } from '../../../app/types'
import { useSupportWarning } from '../../../pages/account/SupportDraftWarning'
import { CloseWindowDialog } from '../../../pages/settings/CloseWindowDialog'
import type { UiDomainApi } from '../../bridge'

interface CloseWindowPromptProps {
  service: UiDomainApi<CloseWindowDomainService>
  platform: DesktopPlatform
  loginExpired: boolean
}

type Asked = Extract<UiCloseWindowEvent, { readonly type: 'close-asked' }>

/** 设置里选了“每次询问”，点关闭按钮时主进程请这里问一句。没答应的话它会改用系统询问框。 */
export function CloseWindowPrompt({ service, platform, loginExpired }: CloseWindowPromptProps) {
  const [asked, setAsked] = useState<Asked>()
  // 截图核对可能在询问框打开后才完成。主进程仍用提问时的快照判断是否需要补问。
  const { pending } = useSupportWarning()

  useEffect(() => service.subscribe((event) => {
    if (event.type === 'close-asked') setAsked(event)
    else if (event.type === 'close-withdrawn') setAsked((current) => current?.requestId === event.requestId ? undefined : current)
  }), [service])

  const requestId = asked?.requestId
  // 画出来了才告诉主进程。它已经改用系统询问框的，这一份就收掉，不同时开两个。
  useEffect(() => {
    if (!requestId) return undefined
    let current = true
    const withdraw = () => { if (current) setAsked((now) => now?.requestId === requestId ? undefined : now) }
    void service.confirmShown({ requestId }).then((result) => { if (!result.ok) withdraw() }).catch(withdraw)
    return () => { current = false }
  }, [requestId, service])

  if (!asked) return null

  function answer(choice: UiCloseChoice, remember: boolean): void {
    if (!asked) return
    setAsked(undefined)
    void service.answer({ requestId: asked.requestId, choice, remember }).catch(() => undefined)
  }

  return (
    <CloseWindowDialog
      key={asked.requestId}
      platform={platform}
      runningTaskCount={asked.runningTaskCount}
      quitWarning={asked.quitWarning}
      unsavedBoardCount={asked.unsavedBoardCount}
      supportDraft={pending}
      loginExpired={loginExpired}
      settingsDraftWarning={asked.settingsDraftWarning}
      onConfirm={answer}
      onClose={() => answer('cancel', false)}
    />
  )
}
