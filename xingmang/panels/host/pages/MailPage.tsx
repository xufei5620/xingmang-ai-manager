import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { MailDomainService } from '../../../core/mail-contract'
import { MailApp, settleMailView } from '../../pages/mail/MailApp'
import { describeDisclosure } from '../../pages/mail/mail-view'
import { MailDraftContext } from '../../pages/mail/unsaved-mail'
import { UpdateDraftDialog, useLeaveGuard, useUpdateEditor } from '../../pages/shared/unsaved-text'
import { Button } from '../../ui/controls'
import type { UiDomainApi } from '../bridge'
import { mailMemoryOf } from '../page-drafts'
import { mailReminderRequest } from '../page-request'
import { unsavedWorkOf } from '../unsaved-work'
import { defineHostPage, type HostPageProps } from './define'
import { untilLoginEnds } from './launch-tool'
import { createMailController } from './mail-controller'

declare module '../bridge' {
  interface UiDomainApis { readonly mail: UiDomainApi<MailDomainService> }
}

const clockMs = 60_000
function MailHostPage({ domains, accountScope, signedIn, back, showToast, navigate }: HostPageProps<'mail'>) {
  const memory = mailMemoryOf(accountScope)
  const leave = useLeaveGuard()
  const [now, setNow] = useState(() => new Date())
  // navigate 每次画都是新的，写进下面的依赖会让数据一直重新读。
  const go = useRef(navigate)
  useEffect(() => { go.current = navigate }, [navigate])
  const controller = useMemo(() => createMailController({
    api: domains.mail, memory, leave,
    writeClipboard: (text) => navigator.clipboard.writeText(text),
    notify: showToast,
    openRecharge: () => { go.current('recharge') },
  }), [memory, leave, showToast])

  // 同一个人续期只换接口。下一次点击之前先收起旧会话的操作，读到新状态再开放。
  // 旧页离开前收回全局提示里的邮件摘要，登录失效时也不等下一次绘制。
  useLayoutEffect(() => {
    const stop = controller.start(signedIn ? domains.mail : null, mailReminderRequest(domains))
    const unsubscribe = untilLoginEnds(stop)
    return () => { unsubscribe(); stop() }
  }, [controller, domains, signedIn])
  useEffect(() => {
    const timer = window.setInterval(() => { setNow(new Date()) }, clockMs)
    return () => { window.clearInterval(timer) }
  }, [])

  const { state: confirmed, stateFailure, unconfirmedSetup, view, ...shown } = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  // 核实连接、续期时保留正在填的这一页。换人或离页时表单照常卸载，授权码不进跨页记忆。
  const state = confirmed ?? (view.screen === 'setup' && view.step === 'credential' ? unconfirmedSetup : null)
  // 只保留输入中的词，不拿上次的邮箱状态恢复操作。重新读取失败也要继续挡住离页和退出。
  const keyword = useState('')
  const [text, setText] = keyword
  const current = state && settleMailView(view, state)
  const hasFilter = current?.screen === 'settings' || (current?.screen === 'setup' && current.step === 'privacy' && state?.settingsLost)
  if (state && !hasFilter && text) setText('')
  const dirty = !!text.trim()
  const work = unsavedWorkOf(accountScope)
  useLayoutEffect(() => dirty ? work.trackMailDraft() : undefined, [dirty, work])
  // 过滤表单在续期时已卸载。这里仍能编辑原稿，但不能拿过期的邮箱设置提交。
  const discard = useCallback(() => setText(''), [])
  const editor = useUpdateEditor('邮件过滤关键词', !state && dirty, false, discard)
  if (editor) return (
    <UpdateDraftDialog editor={editor} label="邮件过滤关键词">
      <div className="mail-keyword-input">
        <input data-autofocus value={text} maxLength={40} aria-label="添加关键词" onChange={(event) => setText(event.target.value)} />
      </div>
      <p className="settings-lead">还没有添加这个词，登录原账号并读取邮件设置后才能添加。</p>
    </UpdateDraftDialog>
  )
  if (!state) {
    // 联网后会自动登录，这时叫客户“请先登录”，他会去退出重来。
    if (!signedIn) return <div className="mail-empty" role="status"><p>登录恢复后显示邮件汇报</p></div>
    return stateFailure === null ? <div className="mail-empty" role="status"><p>正在读取</p></div>
      : <div className="mail-empty" role="alert"><p>{stateFailure}</p><Button onClick={controller.reloadState}>重新读取</Button></div>
  }
  return (
    <MailDraftContext value={{ track: work.trackMailDraft, keyword }}>
      <MailApp
        data={{
          state, ...shown, now, disclosure: describeDisclosure, initialAddress: memory.addressDraft,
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
    </MailDraftContext>
  )
}

export const mailPage = defineHostPage({
  id: 'mail',
  requires: ['mail'],
  entry: { label: '邮件汇报', icon: 'mail-open' },
  insideApp: true,
  Page: MailHostPage,
})
