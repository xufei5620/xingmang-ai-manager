import { useRef, useState } from 'react'
import { buildSupportDraft } from '../../pages/help/support-message'
import type { SupportDraft, SupportRequest } from '../../pages/help/types'
import { useLatestRequest } from '../latest-request'
import { settle } from '../settings/use-loaded'
import { unsavedWorkOf } from '../unsaved-work'
import type { HostPageProps } from './define'

interface DraftMemory {
  draft: SupportDraft | null
  loaded: boolean
  saved: Promise<boolean>
  unsavedText: boolean
}

// 反复打开又关掉时，只有最后一次的结果是真的，前面的不排在它前头。
const keepEditing = Symbol()

// 只有这次登录能用截图。切换页面或续期仍用同一份，换人、退出后不再能取到。
const memories = new WeakMap<object, DraftMemory>()

function memoryOf(scope: object): DraftMemory {
  const memory = memories.get(scope) ?? { draft: null, loaded: false, saved: Promise.resolve(true), unsavedText: false }
  memories.set(scope, memory)
  return memory
}

export function useSupportDraft({ accountScope, signedIn, domains: { diagnostics }, showToast }: HostPageProps<'diagnostics'>) {
  const memory = memoryOf(accountScope)
  const latest = useLatestRequest()
  const [opening, setOpening] = useState(false)
  const [draft, setDraft] = useState<SupportDraft | null>(null)
  const editing = useRef<SupportDraft | null>(null)

  function reportPending() {
    const screenshot = memory.draft?.screenshot
    const text = memory.draft?.text && memory.unsavedText
    unsavedWorkOf(accountScope).setSupportDraft(screenshot ? (text ? 'both' : 'screenshot') : text ? 'text' : undefined)
  }

  function display(next: SupportDraft | null) {
    editing.current = next
    setDraft(next)
  }

  async function open(request: SupportRequest) {
    const current = latest.begin()
    if (signedIn && !memory.loaded && !memory.draft) {
      setOpening(true)
      const result = await settle(() => diagnostics.getSupportDraft())
      if (!current()) return
      setOpening(false)
      if (result.ok) {
        memory.loaded = true
        memory.draft = result.data
      } else {
        showToast({ text: '上次的草稿暂时读不出来，这次编辑只在当前登录期间保留' })
      }
    }
    // 来自文章、搜索或检测的建议只填在空白处，不能冲掉客户写的内容或截图。
    display(memory.draft ?? buildSupportDraft(request))
  }

  function save({ topic, text, includeReport }: SupportDraft) {
    // 不等关窗才交，退出时由主程序收尾。明确挑出这三个字段，不把附件传给存档。
    const pending = settle(() => diagnostics.saveSupportDraft({ topic, text, includeReport })).then((result) => result.ok)
    memory.saved = pending
    memory.unsavedText = !!text
    reportPending()
    void pending.then((saved) => {
      // 切页后还要报结果，但上一笔写完不能替后来编辑的文字撤掉提醒。
      if (memory.saved !== pending) return
      memory.unsavedText = !saved && !!text
      reportPending()
    })
    return pending
  }

  function change(patch: Partial<SupportDraft>) {
    // 截图回来时可能已经多写了几行，也可能刚刚清空，不能套用点击截图那一刻的原文。
    if (!editing.current) return
    const next = { ...editing.current, ...patch }
    display(next)
    const previous = memory.draft
    memory.draft = next.text || next.screenshot ? next : null
    // 移除截图和确认发送都走这里。仅关闭弹窗时仍要能接着编辑。
    const screenshotId = previous?.screenshot?.id
    if (screenshotId && !next.screenshot) void settle(() => diagnostics.releaseSupportScreenshot({ screenshotId }))
    const { topic, text, includeReport } = next
    const changed = !previous || previous.text !== text || previous.topic !== topic || previous.includeReport !== includeReport
    if (memory.loaded && (text || previous?.text) && changed) void save(next)
    else {
      if (!memory.loaded) memory.unsavedText = !!text
      reportPending()
    }
  }

  function forgetMissingScreenshot(checked: SupportDraft['screenshot']) {
    // 检查期间客户可能又截了一张或改了字。只移掉当时那一张，保留当前文字。
    if (!checked || editing.current?.screenshot !== checked) return
    change({ screenshot: undefined })
    showToast({ text: '截图没有保留，请重新截取' })
  }

  async function close() {
    const current = latest.begin()
    const last = editing.current
    display(null)
    setOpening(false)
    if (!last) return
    const kept = memory.draft
    let saved = await memory.saved
    if (!current()) return
    if (!saved && memory.loaded) saved = await save(last)
    if (!current()) return
    if (!kept) {
      if (!saved) showToast({ text: '本机草稿未能清空，重新打开时可能还会看到原文' })
      return
    }
    const text = !saved ? '草稿未能保存到本机，重新打开时可能不是最新内容'
      : !signedIn || !memory.loaded ? '内容仅在本次使用期间保留'
        : kept.screenshot ? '内容已保留，退出星芒后截图会清除' : '内容已保留'
    showToast({ text, actionLabel: '继续编辑', actionGroup: keepEditing, onAction: () => { if (current()) display(kept) } })
  }

  function sent() {
    change({ text: '', screenshot: undefined })
    void close()
  }

  return { draft, opening, open, change, close, sent, forgetMissingScreenshot }
}
