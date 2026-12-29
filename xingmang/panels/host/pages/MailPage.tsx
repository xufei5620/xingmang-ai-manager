import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { MailDomainService } from '../../../core/mail-contract'
import { MailApp } from '../../pages/mail/MailApp'
import { describeDisclosure } from '../../pages/mail/mail-view'
import { MailDraftContext } from '../../pages/mail/unsaved-mail'
import { useLeaveGuard } from '../../pages/shared/unsaved-text'
import { Button } from '../../ui/controls'
import type { UiDomainApi } from '../bridge'
import { unsavedWorkOf } from '../unsaved-work'
import { defineHostPage, type HostPageProps } from './define'
import { untilLoginEnds } from './launch-tool'
import { createMailController, createMailPageMemory, type MailPageMemory } from './mail-controller'

declare module '../bridge' {
  interface UiDomainApis { readonly mail: UiDomainApi<MailDomainService> }
}

const clockMs = 60_000
/** 停在哪一屏、写到一半的回信跟着人走：换到别的页面时续上登录，回来还在。 */
const memories = new WeakMap<object, MailPageMemory>()

function memoryOf(accountScope: object): MailPageMemory {
  const memory = memories.get(accountScope) ?? createMailPageMemory()
  memories.set(accountScope, memory)
  return memory
}

function MailHostPage({ domains, accountScope, signedIn, platform, back, showToast, navigate }: HostPageProps<'mail'>) {
  const memory = memoryOf(accountScope)
  const leave = useLeaveGuard()
  const [now, setNow] = useState(() => new Date())
  // navigate 每次画都是新的，写进下面的依赖会让数据一直重新读。
  const go = useRef(navigate)
  useEffect(() => { go.current = navigate }, [navigate])
  const controller = useMemo(() => createMailController({
    api: domains.mail, memory, leave,
    pasteKeys: platform === 'macos' ? '⌘V' : 'Ctrl+V',
    readClipboard: () => navigator.clipboard.readText(),
    writeClipboard: (text) => navigator.clipboard.writeText(text),
    notify: showToast,
    openRecharge: () => { go.current('recharge') },
  }), [domains, memory, leave, platform, showToast])

  // 旧页离开前收回全局提示里的邮件摘要，登录失效时也不等下一次绘制。
  useLayoutEffect(() => {
    if (!signedIn) return
    const stop = controller.start()
    const unsubscribe = untilLoginEnds(stop)
    return () => { unsubscribe(); stop() }
  }, [controller, signedIn])
  useEffect(() => {
    const timer = window.setInterval(() => { setNow(new Date()) }, clockMs)
    return () => { window.clearInterval(timer) }
  }, [])

  const { state: confirmed, stateFailure, unconfirmedSetup, view, ...shown } = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  // 联网后会自动登录，这时叫客户“请先登录”，他会去退出重来。
  if (!signedIn) return <div className="mail-empty" role="status"><p>登录恢复后显示邮件汇报</p></div>
  // 只有还在填的这一页需要保留。换人或离页照常卸载，两格内容始终只在表单自己手里。
  const state = confirmed ?? (view.screen === 'setup' && view.step === 'credential' ? unconfirmedSetup : null)
  if (!state) {
    return stateFailure === null ? <div className="mail-empty" role="status"><p>正在读取</p></div>
      : <div className="mail-empty" role="alert"><p>{stateFailure}</p><Button onClick={controller.reloadState}>重新读取</Button></div>
  }
  return (
    <MailDraftContext.Provider value={unsavedWorkOf(accountScope).trackMailDraft}>
      <MailApp
        data={{
          state, ...shown, now, disclosure: describeDisclosure,
          connectionCheck: confirmed ? undefined : { failure: stateFailure, reload: controller.reloadState },
        }}
        view={view}
        actions={controller.actions}
        replyWork={memory.replyWork}
        back={back}
        onView={controller.show}
        onRetryCleanup={controller.reloadState}
        notify={showToast}
      />
    </MailDraftContext.Provider>
  )
}

export const mailPage = defineHostPage({
  id: 'mail',
  requires: ['mail'],
  entry: { label: '邮件汇报', icon: 'mail-open' },
  insideApp: true,
  Page: MailHostPage,
})
