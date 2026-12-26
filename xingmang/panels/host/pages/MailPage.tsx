import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { MailDomainService } from '../../../core/mail-contract'
import { MailApp } from '../../pages/mail/MailApp'
import { Button } from '../../ui/controls'
import type { UiDomainApi } from '../bridge'
import { defineHostPage, type HostPageProps } from './define'
import { createMailController, createMailPageMemory, type MailPageMemory } from './mail-controller'

declare module '../bridge' {
  interface UiDomainApis { readonly mail: UiDomainApi<MailDomainService> }
}

const clockMs = 60_000
const memories = new WeakMap<object, MailPageMemory>()
const shownReminders = new Set<string>()

/** 给客户用之前要 Alex 看过，改字也要先问他。 */
export function describeDisclosure(modelName: string): string {
  const gap = (side: 'left' | 'right') => /^[a-z0-9]$/i.test((side === 'left' ? modelName[0] : modelName.at(-1)) ?? '') ? ' ' : ''
  return `未过滤的邮件，标题和正文将经星芒服务器发送给${gap('left')}${modelName}${gap('right')}分析。发件人和收件时间不会发送。生成回信草稿或翻译时，会再发送一次该邮件。自动过滤无法保证识别全部隐私邮件。可以随时关闭并删除本机的汇报。`
}

function MailHostPage({ domains, platform, showToast, navigate }: HostPageProps<'mail'>) {
  // 同一个人续期会换成新的一份 domains，停在哪一屏、写到一半的回信跟着带过去。
  const [memory] = useState(() => memories.get(domains) ?? createMailPageMemory())
  const [now, setNow] = useState(() => new Date())
  // navigate 每次画都是新的，写进下面的依赖会让数据一直重新读。
  const go = useRef(navigate)
  useEffect(() => { go.current = navigate }, [navigate])
  const controller = useMemo(() => createMailController({
    api: domains.mail, memory, shownReminders,
    pasteKeys: platform === 'macos' ? '⌘V' : 'Ctrl+V',
    readClipboard: () => navigator.clipboard.readText(),
    writeClipboard: (text) => navigator.clipboard.writeText(text),
    notify: showToast,
    openRecharge: () => { go.current('recharge') },
  }), [domains, memory, platform, showToast])

  useEffect(() => {
    memories.set(domains, memory)
    return controller.start()
  }, [controller, domains, memory])
  useEffect(() => {
    const timer = window.setInterval(() => { setNow(new Date()) }, clockMs)
    return () => { window.clearInterval(timer) }
  }, [])

  const { state, stateFailure, view, ...shown } = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  if (!state) {
    return stateFailure === null ? <div className="mail-empty" role="status"><p>正在读取</p></div>
      : <div className="mail-empty" role="alert"><p>{stateFailure}</p><Button onClick={controller.reloadState}>重新读取</Button></div>
  }
  return (
    <MailApp
      data={{ state, ...shown, now, disclosure: describeDisclosure }}
      view={view}
      actions={controller.actions}
      replyWork={memory.replyWork}
      back={{ label: '首页', onBack: () => navigate('home') }}
      onView={controller.show}
      notify={showToast}
    />
  )
}

export const mailPage = defineHostPage({
  id: 'mail',
  requires: ['mail'],
  entry: { label: '每日邮件', icon: 'mail' },
  insideApp: true,
  Page: MailHostPage,
})
