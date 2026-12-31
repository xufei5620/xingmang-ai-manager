import type { ChatDomainService, ChatDraft, ChatDraftsSnapshot } from '../../../core/index'
import type { ChatSessionState, OpenConversation } from './chat-session'
import { joinExtras, needsImageConfirmation, noExtras, sameExtras, toExtras, type DraftExtras } from './draft-extras'

type Words = Omit<ChatDraft, 'conversationId'> & { readonly homeFolderId?: string }
type SplitDrafts = (source: OpenConversation, target: OpenConversation) => { left: OpenConversation; next: OpenConversation }

interface DraftMoveResult {
  ok: boolean
  reason?: string
}

function failedMove(result: Awaited<ReturnType<ChatDomainService['saveDraft']>>): DraftMoveResult {
  if (!result.ok) return { ok: false, reason: result.error.customerMessage }
  if (result.data.problem === 'no-room') return { ok: false, reason: '草稿空间不足，请先清理不需要的草稿再试。' }
  if (result.data.cause === 'disk-full') return { ok: false, reason: '磁盘已满，请腾出空间再试。' }
  if (result.data.cause === 'in-use') return { ok: false, reason: '文件可能被其他程序占用，请关闭占用它的程序再试。' }
  return { ok: false, reason: '草稿未能写入电脑，请检查磁盘空间后重试。' }
}

interface Handed {
  readonly words: Words
  /** 恢复时要接回两段的首页。保留原稿的分界和末尾排版，直到能存成一段。 */
  readonly homeBase?: string
  /** 等这一版写入或清除的回执，旧版本的回执不算。 */
  readonly pending: boolean
  /** 主程序没替客户留住：太长、存满了，或者这一次没交成。 */
  readonly lost: boolean
  readonly tooLong: boolean
}

export interface DraftKeeperOptions {
  readonly chat: Pick<ChatDomainService, 'listDrafts' | 'saveDraft'>
  getState(): ChatSessionState
  notify(text: string): void
  /** 上次没发出去的字读回来了，填回输入框。 */
  onRestore(drafts: ReadonlyArray<ChatDraft>, folder: ChatDraftsSnapshot['homeFolder']): void
  /** `atRisk`：写不进去、没地方写的，现在走就没了。`saving`：交给主程序了、还没回话，或删空还没确认，走的时候会等它写完。 */
  onRiskChange(risk: { readonly atRisk: boolean; readonly saving: boolean }): void
}

const tooLongMessage = '这段文字太长，退出账号或关闭星芒后不会保留'
const noRoomMessage = '没发出去的文字太多，这一段在退出账号或关闭星芒后不会保留'
const notReadMessage = '上次没发出去的文字暂时读不出来，现在写的在退出账号或关闭星芒后不会保留'
const partNotReadMessage = '有一段上次没发出去的文字暂时读不出来，读到以前，在那里新写的内容退出账号或关闭星芒后不会保留'
const notWrittenMessages = {
  'disk-full': '磁盘满了，没发出去的文字存不进电脑，退出账号或关闭星芒后不会保留，请先清理磁盘',
  'in-use': '没发出去的文字暂时存不进电脑，可能有别的程序正占着星芒的文件，退出账号或关闭星芒后不会保留',
  unknown: '没发出去的文字没能存到电脑上，退出账号或关闭星芒后不会保留，可能是磁盘满了，或者有别的程序正占着星芒的文件',
}

/** 上次的字正被别的程序占着，隔多久再读一次，用完了就一直按最后一个。读到第几次还不行就说一声。 */
const readAgainDelays = [2_000, 5_000, 15_000, 30_000]
const readsBeforeTelling = 2
/** 写不进电脑的，主程序自己隔一会儿再写。界面也照这个间隔再交一遍，才知道写进去了没有。 */
const handAgainDelay = 10_000

// 首页只存文字和待补选的内容，没有上次的分工开关。只给这份稿子所在的界面快照做标记，不另存原文。
const restoredHomeDrafts = new WeakSet<ChatSessionState>()

export function hasRestoredHomeDraft(state: ChatSessionState): boolean {
  return restoredHomeDrafts.has(state)
}

/** 没发出去的字放回输入框。里面已经有字的接在前面，两边都不丢。 */
export function joinWords(returned: string, draft: string): string {
  if (returned.trim() === '') return draft
  return draft.trim() === '' ? returned : `${returned.trimEnd()}\n${draft}`
}

function comparableHomeText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n')
  let end = lines.length
  while (end && lines[end - 1] === '\n') end -= 1
  return lines.slice(0, end)
}

/** 输入框可能换掉换行格式。同一段沿用存档的原排版，缩进和段落不同的仍保留两段。 */
export function joinHomeWords(saved: string, typed: string): string {
  if (saved === typed || comparableHomeText(saved) === comparableHomeText(typed)) return saved
  return joinWords(saved, typed)
}

/** 只拆恢复时接起来的两段。客户也改过前半段时，必须能按原样拼回输入框。 */
function splitHomeWords(merged: string, original: string, limit: number): Pick<Words, 'text' | 'homeOverflow'> | undefined {
  const first = original.trimEnd()
  const unchanged = merged.startsWith(first + '\n')
  const split = unchanged ? first.length : merged.lastIndexOf('\n', limit)
  if (split <= 0 || merged.length - split - 1 > limit) return
  const text = unchanged ? original : merged.slice(0, split)
  const homeOverflow = merged.slice(split + 1)
  if (!text.trim() || !homeOverflow.trim() || joinWords(text, homeOverflow) !== merged) return
  return { text, homeOverflow }
}

/** 还没写字也记下选过的附件和技能名称，下次提醒客户重新选择。 */
function toWords(text: string, extras: DraftExtras): Words {
  return extras.length === 0 ? { text } : { text, extras }
}

function homeWordsOf({ homeText, homeMissing, homeAttachments, homeSkills, folders, folderId, startProject }: ChatSessionState, supportsFolder: boolean): Words {
  // 新建时项目是替客户放好的，一个字没写就不用记，下次打开也不用说少了它。
  const folderName = startProject ? homeText.trim() === '' ? undefined : startProject.name : folders.find(({ id }) => id === folderId)?.name
  const words = toWords(homeText, joinExtras(homeMissing, toExtras(homeAttachments, homeSkills, folderName)))
  return supportsFolder && folderId && !startProject && folderName && !homeMissing.some(item => item.kind === 'folder')
    ? { ...words, homeFolderId: folderId } : words
}

/** 同名截图也各占一个位置。分次补选后，切到另一条问题和关窗都按同一个顺序记名字。 */
export function outgoingExtrasOf({ outgoing, outgoingAttachments = [], outgoingSkills = [], outgoingMissing = noExtras }: OpenConversation): DraftExtras {
  if (outgoing?.retrySlots) return [...outgoing.retrySlots.map(slot => slot.extra), ...toExtras([], outgoingSkills)]
  return [...outgoingMissing, ...toExtras(outgoingAttachments, outgoingSkills)]
}

/** 部分补回时仍按原位置各记一个名字。同名不能去重，已确认的图片记新名字。 */
function composerExtrasOf({ draftSlots, missing = noExtras, attachments, skills }: OpenConversation): DraftExtras {
  if (!draftSlots) return joinExtras(missing, toExtras(attachments, skills))
  const ordered = draftSlots.map(slot => slot.file ? toExtras([slot.file], [])[0] : slot.extra)
  // 等客户指认的图片仍用原来的占位，不能同时把候选图也记成下一次必选的附件。
  let pending = draftSlots.filter(needsImageConfirmation).length
  const added = attachments.filter(file => {
    if (draftSlots.some(slot => slot.file === file)) return false
    if (file.kind !== 'image' || !pending) return true
    pending -= 1
    return false
  })
  const others = missing.filter(extra => !draftSlots.some(slot => slot.extra === extra))
  return [...ordered, ...joinExtras(others, toExtras(added, skills))]
}

/** 说不准发没发出去的那一句单独记，下次打开先对一遍记录。占用挡下的那句另存，其他没发出的字放回输入框。 */
function wordsOf(view: OpenConversation): Words {
  const { text, outgoing, outgoingRepeats, forkDraft, choice, retryChoice, heldQuestions } = view
  const extras = composerExtrasOf(view)
  const held = heldQuestions?.length ? { heldQuestions } : {}
  const forkDraftChoice = forkDraft && text.trim() ? choice : undefined
  const typed = { ...toWords(text, extras), ...held, ...(outgoing && forkDraftChoice && { forkDraftChoice }) }
  if (!outgoing) return forkDraftChoice ? { ...typed, continuation: forkDraftChoice } : typed
  const outgoingExtras = outgoingExtrasOf(view)
  const { kind } = outgoing.status
  if (kind === 'sending' || (kind === 'blocked' && outgoing.status.code === 'SEND_UNCONFIRMED')) {
    return {
      ...typed,
      ...(retryChoice && { continuation: retryChoice }),
      unconfirmedText: outgoing.text,
      ...(outgoingExtras.length > 0 ? { unconfirmedExtras: outgoingExtras } : {}),
      ...(outgoingRepeats ? { unconfirmedRepeats: outgoingRepeats } : {}),
    }
  }
  // 已知没有交出去的原句和下一句不能拼在一起。重开后只让客户手动重试。
  if (retryChoice) return {
    ...typed,
    continuation: { ...retryChoice, retryText: outgoing.text, ...(outgoingExtras.length > 0 && { retryExtras: outgoingExtras }) },
  }
  return { ...toWords(joinWords(outgoing.text, text), joinExtras(outgoingExtras, extras)), ...held, ...(forkDraftChoice && { continuation: forkDraftChoice }) }
}

function sameChoice(a: Words['forkDraftChoice'], b: Words['forkDraftChoice']): boolean {
  return a?.modelId === b?.modelId && a?.reasoningEffort === b?.reasoningEffort && a?.permissionMode === b?.permissionMode
    && a?.interactionMode === b?.interactionMode && a?.fastMode === b?.fastMode
}

function sameWords(left: Words | undefined, right: Words): boolean {
  const a = left?.continuation
  const b = right.continuation
  return (left?.text ?? '') === right.text && left?.unconfirmedText === right.unconfirmedText && left?.unconfirmedRepeats === right.unconfirmedRepeats
    && left?.heldQuestions === right.heldQuestions && left?.homeFolderId === right.homeFolderId
    && sameExtras(left?.extras, right.extras) && sameExtras(left?.unconfirmedExtras, right.unconfirmedExtras)
    && sameChoice(a, b) && sameChoice(left?.forkDraftChoice, right.forkDraftChoice)
    && a?.retryText === b?.retryText && sameExtras(a?.retryExtras, b?.retryExtras)
}

function isEmpty({ text, unconfirmedText, extras, continuation, heldQuestions }: Words): boolean {
  return text.trim() === '' && !unconfirmedText && !extras?.length && !continuation?.retryText && !heldQuestions?.length
}

/**
 * 没发出去的字，退出登录、关掉软件以后都要还在。改了就马上交给主程序，由它攒着写盘：
 * 退出、换账号、关软件都是主程序在管，不用等界面。每一次都写明是谁的，晚到了也落不到别人名下。
 */
export function createDraftKeeper({ chat, getState, notify, onRestore, onRiskChange }: DraftKeeperOptions) {
  /** 读回来以前是 null。这之前一个字都不交，不然会盖掉上次存的。 */
  let kept: Pick<ChatDraftsSnapshot, 'owner' | 'maxTextLength' | 'supportsHomeOverflow'> & { supportsFolder: boolean } | null = null
  let round = 0
  let hasRestoredHomeText = false
  /** 写不进电脑这件事说过了，写得进去以后再出事才再说。 */
  let toldNotWritten = false
  let handAgain: ReturnType<typeof setTimeout> | undefined
  let reads = 0
  let readAgain: ReturnType<typeof setTimeout> | undefined
  /** 还没读出来的那几处，null 是首页。读到以前那一处一个字都不交。 */
  let unread: ReadonlySet<string | null> = new Set()
  /** 已经交给主程序的，null 是首页。 */
  const handed = new Map<string | null, Handed>()
  /** 交接的两份由 move 写，别让普通保存抢在交接回执之前清掉其中一份。 */
  let moving: { from: string; to: string } | undefined
  /** 读回来了、那条对话还没打开。 */
  const waiting = new Map<string, ChatDraft>()
  // 再贴的截图也可能叫“截图”。每次补选都确认一次保存结果，之后的界面刷新不重复写。
  const handedSelections = new WeakSet<NonNullable<OpenConversation['outgoing']>>()

  function reportRisk() {
    const all = [...handed.values()]
    onRiskChange({ atRisk: !!moving || all.some(({ lost }) => lost), saving: all.some(({ pending }) => pending) })
  }

  async function hand(id: string | null, words: Words, transfer?: typeof moving): Promise<void> {
    if (!kept || (moving && moving !== transfer && (id === moving.from || id === moving.to))) return
    if (unread.has(id)) {
      handed.set(id, { words, tooLong: false, pending: false, lost: !isEmpty(words) })
      return reportRisk()
    }
    const { owner, maxTextLength } = kept
    const before = handed.get(id)
    const homeBase = id === null && words.text.length > maxTextLength ? before?.homeBase : undefined
    const parts = kept.supportsHomeOverflow && homeBase !== undefined ? splitHomeWords(words.text, homeBase, maxTextLength) : undefined
    const tooLong = (!parts && words.text.length > maxTextLength) || (words.unconfirmedText?.length ?? 0) > maxTextLength || (words.continuation?.retryText?.length ?? 0) > maxTextLength
    const entry: Handed = { words, homeBase: parts?.text ?? homeBase, tooLong, pending: !tooLong, lost: tooLong || (before?.lost ?? false) }
    handed.set(id, entry)
    if (tooLong && !before?.tooLong) notify(tooLongMessage)
    // 两段也放不下时保留上次的存档，不能把超长当成主动删空。
    if (tooLong && homeBase !== undefined) return reportRisk()
    // 下一句超长时也要保留之前被挡下的原话。
    if (tooLong && before?.tooLong && words.heldQuestions === before.words.heldQuestions && !words.continuation && !before.words.continuation) return
    reportRisk()
    const short = {
      text: '',
      ...(words.heldQuestions && { heldQuestions: words.heldQuestions }),
      ...(words.continuation?.retryText && words.continuation.retryText.length <= maxTextLength && { continuation: words.continuation }),
    }
    const saved = await chat.saveDraft({ owner, conversationId: id, ...(tooLong ? short : words), ...parts }).catch(() => undefined)
    if (tooLong || handed.get(id) !== entry) return
    // 普通草稿刚转成待核对，随后明确被占用挡下。若带上重试选项就放不下，
    // 把原话和名字放回普通草稿。没拿到明确结果或另有新稿时绝不能这样做。
    const retry = words.continuation
    const pending = before?.words
    let restored = false
    if (saved?.ok && saved.data.problem === 'no-room' && retry?.retryText && !words.text && !words.extras?.length
      && pending?.unconfirmedText === retry.retryText && !pending.continuation && !pending.text && !pending.extras?.length) {
      const original = toWords(retry.retryText, retry.retryExtras ?? noExtras)
      const result = await chat.saveDraft({ owner, conversationId: id, ...original, ...(words.heldQuestions && { heldQuestions: words.heldQuestions }) }).catch(() => undefined)
      if (handed.get(id) !== entry) return
      restored = !!result?.ok && result.data.kept
    }
    const lost = !saved?.ok || !saved.data.kept
    handed.set(id, { ...entry, pending: false, lost })
    // 刚点了发送、只有那一句没记下的不说：它还在屏幕上，说了像是没发成。
    const typed = words.text.trim() !== '' || !!words.extras?.length || !!words.continuation?.retryText || !!words.heldQuestions?.length
    if (saved?.ok && saved.data.problem === 'not-written') {
      handAgain ??= setTimeout(handLost, handAgainDelay)
      if (typed && !toldNotWritten) notify(notWrittenMessages[saved.data.cause ?? 'unknown'])
      toldNotWritten ||= typed
    } else if (saved?.ok) {
      if (lost && !entry.lost) notify(restored ? '草稿空间不足，已保留原话。重开后请核对模型和权限再发送' : noRoomMessage)
      // 清掉一段不用占地方，短的一段也可能正好写得下。都写进去了才算好了，不然隔一会儿就说一遍。
      if (typed && !lostSomething()) toldNotWritten = false
    } else if (saved?.error.code === 'INVALID_INPUT' && words.heldQuestions?.length && !entry.lost) {
      // 超过列表上限时，主程序会在写入前拒绝整份草稿。
      notify(noRoomMessage)
    }
    reportRisk()
  }

  function lostSomething(): boolean {
    return [...handed.values()].some(({ lost, tooLong }) => lost && !tooLong)
  }

  /** 没留住的再交一遍。太长的交了也一样。 */
  function handLost() {
    clearTimeout(handAgain)
    handAgain = undefined
    for (const [id, { words, lost, tooLong, pending }] of [...handed]) if (lost && !tooLong && !pending) void hand(id, words)
  }

  function follow() {
    const state = getState()
    if (hasRestoredHomeText) {
      if (state.homeText.trim()) restoredHomeDrafts.add(state)
      else hasRestoredHomeText = false
    }
    const boxes: ReadonlyArray<readonly [string | null, Words]> = [[null, homeWordsOf(state, !!kept?.supportsFolder)], ...Object.entries(state.conversations).map(([id, view]) => [id, wordsOf(view)] as const)]
    if (!kept) return onRiskChange({ atRisk: boxes.some(([, words]) => !isEmpty(words)), saving: false })
    for (const [id, words] of boxes) {
      const outgoing = id === null ? undefined : state.conversations[id]?.outgoing
      const selected = outgoing?.retrySlots && !handedSelections.has(outgoing)
      if (selected) handedSelections.add(outgoing)
      if (selected || !sameWords(handed.get(id)?.words, words)) void hand(id, words)
    }
    reportRisk()
  }

  /** 旧稿先记下要送去的对话和交接后留下的内容。新稿回执之前，任一处失败都能从旧稿找回。 */
  async function move(from: string, to: string, split: SplitDrafts): Promise<DraftMoveResult> {
    const source = getState().conversations[from]
    const target = getState().conversations[to]
    if (!kept || !source || !target || from === to || moving || unread.has(from) || unread.has(to)) return { ok: false }
    const { owner, maxTextLength } = kept
    const { left, next } = split(source, target)
    // 只有明确没发出的原句才可以搬。交接记录只带正文和名称，不携带旧对话的重试指令。
    const original = wordsOf(source.retryChoice && source.outgoing?.status.kind === 'blocked' ? { ...source, retryChoice: undefined } : source)
    const remainder = wordsOf(left)
    const destination = wordsOf(next)
    if (original.text.length > maxTextLength || destination.text.length > maxTextLength) return { ok: false, reason: '草稿过长，请缩短后再试。' }
    const transfer = { from, to }
    moving = transfer
    reportRisk()
    async function transferWords(sender: string, receiver: string, before: Words, stay: Words, arrive: Words): Promise<DraftMoveResult> {
      const prepared = await chat.saveDraft({
        owner, conversationId: sender, ...before,
        folderMove: { to: receiver, text: stay.text, ...(stay.extras && { extras: stay.extras }) },
      })
      if (moving !== transfer) return { ok: false }
      if (!prepared.ok || !prepared.data.kept) return failedMove(prepared)
      // 记录实际写下的版本。接收失败时，follow 会恢复原来单独保存的重试选项。
      handed.set(sender, { words: before, tooLong: false, pending: false, lost: false })
      if (!getState().conversations[from] || !getState().conversations[to]) return { ok: false }
      const saved = await chat.saveDraft({ owner, conversationId: receiver, ...arrive, folderMove: { from: sender } })
      if (moving !== transfer) return { ok: false }
      if (!saved.ok || !saved.data.kept) return failedMove(saved)
      handed.set(receiver, { words: arrive, tooLong: false, pending: false, lost: false })
      return { ok: true }
    }
    try {
      const saved = await transferWords(from, to, original, remainder, destination)
      if (!saved.ok) return saved
      if (moving !== transfer) return { ok: false }
      const current = getState().conversations[from]
      const received = getState().conversations[to]
      if (!current || !received || current.outgoing !== source.outgoing) return { ok: false }
      const latest = split(current, received)
      const keptHere = wordsOf(latest.left)
      const moved = wordsOf(latest.next)
      const changedHere = !sameWords(remainder, keptHere)
      const changedThere = !sameWords(destination, moved)
      // 等回执时才改了下一句，它已经跟原话到了新处。用同样的两笔交接把它送回去，
      // 否则写完原处、还没从新处撤下就退出，重开时同一份字和附件会出现两次。
      if (changedHere && changedThere && keptHere.text.trim() && keptHere.text.length <= maxTextLength) {
        const returned = await transferWords(to, from, destination, moved, keptHere)
        if (returned.ok || moving !== transfer) return { ok: moving === transfer }
      }
      if (changedHere) await hand(from, keptHere, transfer)
      if (moving !== transfer) return { ok: false }
      if (changedThere) await hand(to, moved, transfer)
      return { ok: moving === transfer }
    } catch {
      return { ok: false }
    } finally {
      if (moving === transfer) moving = undefined
    }
  }

  function loadLater(owner: string, message: string) {
    clearTimeout(readAgain)
    readAgain = setTimeout(() => void load(owner), readAgainDelays[reads] ?? readAgainDelays.at(-1))
    reads += 1
    if (reads === readsBeforeTelling) notify(message)
  }

  /** 读回这个人上次没发出去的字。已经读过的（例如重新登录），只把没交成的再交一遍，还有没读出来的才再读。 */
  async function load(owner: string): Promise<void> {
    if (kept) handLost()
    if (kept && unread.size === 0) return
    const started = round
    clearTimeout(readAgain)
    const result = await chat.listDrafts().catch(() => undefined)
    if (started !== round) return
    if (!result?.ok) {
      // 换登录时读不到的，换完会再叫一次。
      if (result?.error.retryable) loadLater(owner, kept ? partNotReadMessage : notReadMessage)
      return
    }
    const { owner: { siteId, userId }, maxTextLength, drafts, unread: left = [], notWritten = false } = result.data
    if (`${siteId}:${userId}` !== owner) return
    // 头一次全要。后来只要上次没读出来的，别的早就在屏幕上了。
    const isNew = (id: string | null) => kept === null || unread.has(id)
    const found = drafts.filter(({ conversationId }) => isNew(conversationId))
    const { homeFolder } = result.data
    unread = new Set(left.filter(isNew))
    const restored = found.map(draft => {
      const { conversationId, homeOverflow, ...words } = draft
      const homeBase = conversationId === null && (homeOverflow !== undefined || getState().homeText.length > 0) ? words.text : undefined
      if (homeOverflow !== undefined) words.text = joinWords(words.text, homeOverflow)
      const saved = conversationId === null && homeFolder ? { ...words, homeFolderId: homeFolder.folderId } : words
      handed.set(conversationId, { words: saved, homeBase, tooLong: false, pending: false, lost: notWritten })
      if (conversationId !== null) waiting.set(conversationId, draft)
      else if (words.text.trim()) hasRestoredHomeText = true
      return { conversationId, ...words }
    })
    onRestore(restored, homeFolder)
    // 都填回去了才开始交，填到一半的空输入框不能当成客户删空了。
    kept = { owner: { siteId, userId }, maxTextLength, supportsHomeOverflow: result.data.supportsHomeOverflow, supportsFolder: homeFolder !== undefined }
    follow()
    // 主程序手里有、电脑里还没有的，再交一遍才知道写进去了没有。
    handLost()
    reportRisk()
    if (unread.size > 0) loadLater(owner, partNotReadMessage)
    else reads = 0
  }

  return {
    /** 输入框变了就叫一次；没变的不会再交。 */
    follow,
    load,
    move,

    /** 打开一条对话时取走它的那一份，只取一次。 */
    take(id: string): ChatDraft | undefined {
      const draft = waiting.get(id)
      waiting.delete(id)
      return draft
    },

    /** 对话移除了，主程序那边自己会清。 */
    forget(id: string) {
      waiting.delete(id)
      handed.delete(id)
      unread = new Set([...unread].filter((other) => other !== id))
    },

    /** 换人、退出。要在清画面之前叫，清掉的那一下不能当成客户自己删空。 */
    stop() {
      round += 1
      hasRestoredHomeText = false
      moving = undefined
      kept = null
      unread = new Set()
      toldNotWritten = false
      reads = 0
      clearTimeout(readAgain)
      clearTimeout(handAgain)
      handAgain = undefined
      handed.clear()
      waiting.clear()
    },
  }
}
