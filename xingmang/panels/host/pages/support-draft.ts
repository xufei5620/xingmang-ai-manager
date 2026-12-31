import { useEffect, useRef, useState } from 'react'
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

type Diagnostics = HostPageProps<'diagnostics'>['domains']['diagnostics']
type Screenshot = SupportDraft['screenshot']

// 主进程只认最后一份报告。重登时客服框也开着，就一起等这一份，不能让后台核对顶掉预览。
const reports = new WeakMap<Diagnostics, { checked: Screenshot; request: ReturnType<Diagnostics['createSupportReport']> }>()

export function readSupportReport(diagnostics: Diagnostics, checked: Screenshot) {
  const pending = reports.get(diagnostics)
  if (checked && pending?.checked === checked) return pending.request
  const request = diagnostics.createSupportReport().finally(() => {
    if (reports.get(diagnostics)?.request === request) reports.delete(diagnostics)
  })
  reports.set(diagnostics, { checked, request })
  return request
}

function memoryOf(scope: object): DraftMemory {
  const memory = memories.get(scope) ?? { draft: null, loaded: false, saved: Promise.resolve(true), unsavedText: false }
  memories.set(scope, memory)
  return memory
}

function reportPending(accountScope: object, memory: DraftMemory) {
  const screenshot = memory.draft?.screenshot
  const text = memory.draft?.text && memory.unsavedText
  unsavedWorkOf(accountScope).setSupportDraft(screenshot ? (text ? 'both' : 'screenshot') : text ? 'text' : undefined)
}

function removeMissingScreenshot(accountScope: object, checked: Screenshot): boolean {
  const memory = memories.get(accountScope)
  // 核对期间可能换过截图，或者又改了字。只丢掉当时那张图，不改保存结果。
  if (!checked || memory?.draft?.screenshot !== checked) return false
  memory.draft = memory.draft.text ? { ...memory.draft, screenshot: undefined } : null
  reportPending(accountScope, memory)
  return true
}

/** 客服框关了、甚至切走了，原账号续上后也要核对关窗提示里的图。 */
export function useSupportScreenshotCheck(accountScope: object, diagnostics: Diagnostics | null, notify: (text: string) => void) {
  useEffect(() => {
    const checked = memories.get(accountScope)?.draft?.screenshot
    if (!diagnostics || !checked) return
    let current = true
    void settle(() => readSupportReport(diagnostics, checked)).then(result => {
      if (current && result.ok && result.data.screenshotAvailable === false && removeMissingScreenshot(accountScope, checked)) {
        notify('截图没有保留，请重新截取')
      }
    })
    return () => { current = false }
  }, [accountScope, diagnostics, notify])
}

export function useSupportDraft({ accountScope, signedIn, domains: { diagnostics }, showToast }: HostPageProps<'diagnostics'>) {
  const memory = memoryOf(accountScope)
  const latest = useLatestRequest()
  const [opening, setOpening] = useState(false)
  const [draft, setDraft] = useState<SupportDraft | null>(null)
  const editing = useRef<SupportDraft | null>(null)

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
    reportPending(accountScope, memory)
    void pending.then((saved) => {
      // 切页后还要报结果，但上一笔写完不能替后来编辑的文字撤掉提醒。
      if (memory.saved !== pending) return
      memory.unsavedText = !saved && !!text
      reportPending(accountScope, memory)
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
    const { topic, text, includeReport } = next
    const changed = !previous || previous.text !== text || previous.topic !== topic || previous.includeReport !== includeReport
    if (memory.loaded && (text || previous?.text) && changed) void save(next)
    else {
      if (!memory.loaded) memory.unsavedText = !!text
      reportPending(accountScope, memory)
    }
  }

  function forgetMissingScreenshot(checked: Screenshot) {
    if (!checked || editing.current?.screenshot !== checked) return
    display({ ...editing.current, screenshot: undefined })
    if (removeMissingScreenshot(accountScope, checked)) showToast({ text: '截图没有保留，请重新截取' })
  }

  async function close() {
    const current = latest.begin()
    const last = editing.current
    display(null)
    setOpening(false)
    if (!last) return
    let saved = await memory.saved
    if (!current()) return
    if (!saved && memory.loaded) saved = await save(last)
    if (!current()) return
    const kept = memory.draft
    if (!kept) {
      if (!saved) showToast({ text: '本机草稿未能清空，重新打开时可能还会看到原文' })
      return
    }
    const text = !saved ? '草稿未能保存到本机，重新打开时可能不是最新内容'
      : !signedIn || !memory.loaded ? '内容仅在本次使用期间保留'
        : kept.screenshot ? '内容已保留，退出星芒后截图会清除' : '内容已保留'
    showToast({
      text, actionLabel: '继续编辑', actionGroup: keepEditing,
      onAction: () => { if (current()) display(memory.draft ?? { ...kept, screenshot: undefined }) },
    })
  }

  function sent() {
    change({ text: '', screenshot: undefined })
    void close()
  }

  return { draft, opening, open, change, close, sent, forgetMissingScreenshot }
}
