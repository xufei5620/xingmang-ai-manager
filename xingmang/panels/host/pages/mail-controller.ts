import type {
  MailAppState, MailBody, MailChange, MailDomainService, MailProviderId, MailRef, MailReminder, MailReport, MailSettingsChange,
} from '../../../core/mail-contract'
import { describeDay } from '../../pages/mail/mail-view'
import { createReplyWorkStore, type ReplyWorkStore } from '../../pages/mail/reply-work'
import type { ActionResult, MailActions, MailMarkReceipt, MailView } from '../../pages/mail/types'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApi } from '../bridge'
import type { PageRequest } from '../page-request'

export type MailApi = UiDomainApi<MailDomainService>

interface MailConnection { readonly mailboxId: string }

/** 换一页再回来还在的那些：停在哪一屏、写到一半的回信。换了人就是另一份。 */
export interface MailPageMemory {
  view: MailView
  readonly replyWork: ReplyWorkStore
  /** 只跟当前账号正在填的表单走，不落盘。授权码永远只留在表单里。 */
  addressDraft?: string
  /** 首次连接跨页、跨登录续期。 */
  connecting: MailProviderId | null
  connectionPage?: {
    recheck(): Promise<void>
    finish(failure?: string): void
  }
  /** 去别页再回来时也要能认出断开的邮箱，保留其余邮箱的草稿。 */
  readonly connections: Map<string, MailConnection>
  readonly draftOwners: Map<string, string>
  /** 同一账号换页时不重复弹已经看过的提醒。 */
  readonly shownReminders: Set<string>
}

export interface MailSnapshot {
  readonly state: MailAppState | null
  readonly stateFailure: string | null
  /** 只让当前页保住原表单。未核实连接结果前，不能拿这份旧状态发起操作。 */
  readonly unconfirmedSetup: MailAppState | null
  readonly connectionFailure: string | null
  readonly connecting: MailProviderId | null
  readonly view: MailView
  readonly report: MailReport | null
  readonly reportFailure: string | null
  readonly marking: ReadonlySet<string>
  readonly markFailure: (MailRef & { readonly message: string }) | null
  readonly body: MailBody | null
  readonly bodyFailure: string | null
}

export interface MailControllerOptions {
  readonly api: MailApi
  readonly memory: MailPageMemory
  readonly writeClipboard: (text: string) => Promise<void>
  leave(open: () => void): void
  notify(message: ToastMessage): void
  openRecharge(): void
}

export interface MailController {
  readonly actions: MailActions
  getSnapshot(): MailSnapshot
  subscribe(listener: () => void): () => void
  show(view: MailView): void
  reloadState(): void
  /** 每次登录都用当次的接口重新订阅、读取，停下后旧接口的通知不再生效。 */
  start(session?: MailApi | null, request?: PageRequest<string>): () => void
}

/** `isLost`：没收到主进程的回音，做没做成不知道。主进程自己说没做的不带它。 */
type Reply<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: { readonly code: string; readonly customerMessage: string }; readonly isLost?: true }

const latestView: MailView = { screen: 'report', reportId: null, mailId: null }
const lostReply = '操作未完成，请重试'
/** 会花钱的几个不能叫客户重试：可能已经开始了，再点一次就多扣一次。 */
const lostStart = '未能确认是否已开始，请先查看汇报'
const lostAnswer = '未收到结果，可能已扣费。再次点击将重新发送并扣费。'

export function createMailPageMemory(): MailPageMemory {
  return { view: latestView, replyWork: createReplyWorkStore(), connecting: null, connections: new Map(), draftOwners: new Map(), shownReminders: new Set() }
}

async function settle<T>(call: Promise<Reply<T>>, fallback = lostReply): Promise<Reply<T>> {
  try {
    return await call
  } catch {
    return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: fallback }, isLost: true }
  }
}

function toAction<T>(result: Reply<T>): ActionResult<T> {
  return result.ok ? { data: result.data } : { error: result.error.customerMessage }
}

export function createMailController(options: MailControllerOptions): MailController {
  const { memory, notify } = options
  let api = options.api
  const listeners = new Set<() => void>()
  const reports = new Map<string, MailReport>()
  const bodies = new Map<string, MailBody>()
  const disconnected = new Set<string>()
  let reminders = new AbortController()
  let reminderRequest: PageRequest<string> | undefined
  const queuedReminders = new Map<string, () => void>()
  const confirmingReminders = new Map<string, AbortSignal>()
  let reading = new Set<string>()
  let isRunning = false
  let readingState: symbol | undefined
  let state: MailAppState | null = null
  let stateFailure: string | null = null
  let unconfirmedSetup: MailAppState | null = null
  let connectionFailure: string | null = null
  let reportFailure: { readonly id: string; readonly message: string } | null = null
  let bodyFailure: { readonly id: string; readonly message: string } | null = null
  const marking = new Set<string>()
  let marks = new AbortController()
  let markFailure: MailSnapshot['markFailure'] = null
  /** 改设置一个接一个存，每次都带上刚存好的版本号。 */
  let saving: Promise<void> = Promise.resolve()
  let saveFailures = 0
  let snapshot = buildSnapshot()

  function shownReportId(): string | null {
    const { view } = memory
    return view.screen === 'report' ? view.reportId ?? state?.reports[0]?.reportId ?? null : null
  }

  function shownMailId(): string | null {
    return memory.view.screen === 'report' ? memory.view.mailId : null
  }

  function buildSnapshot(): MailSnapshot {
    const reportId = shownReportId()
    const mailId = shownMailId()
    const report = reportId === null ? null : reports.get(reportId) ?? null
    return {
      state, stateFailure, unconfirmedSetup, connectionFailure, view: memory.view, connecting: memory.connecting,
      report,
      reportFailure: reportFailure?.id === reportId ? reportFailure?.message ?? null : null,
      marking: new Set(marking),
      markFailure: markFailure?.reportId === reportId ? markFailure : null,
      body: mailId !== null && report?.items.some((mail) => mail.mailId === mailId) ? bodies.get(mailId) ?? null : null,
      bodyFailure: bodyFailure?.id === mailId ? bodyFailure?.message ?? null : null,
    }
  }

  function publish(): void {
    snapshot = buildSnapshot()
    for (const listener of [...listeners]) listener()
  }

  /** 要看的还没读到就去读；读的时候换了别的，回来的照样存着，只是不显示。 */
  function readMissing(): void {
    if (!isRunning) return
    const reportId = shownReportId()
    const mailId = shownMailId()
    if (reportId === null) return
    const report = reports.get(reportId)
    if (!report && reportFailure?.id !== reportId) void readReport(reportId)
    else if (mailId !== null && report?.items.some((mail) => mail.mailId === mailId) && !bodies.has(mailId) && bodyFailure?.id !== mailId) void readBody({ reportId, mailId })
  }

  function mailboxOf(mailId: string): string | undefined {
    for (const report of reports.values()) {
      const mail = report.items.find((item) => item.mailId === mailId)
      if (mail) return mail.mailboxId
    }
    return memory.draftOwners.get(mailId)
  }

  /** 汇报换掉或离开页面时记住回信和翻译的归属，断开一个邮箱不影响其他邮箱。 */
  function releaseReport(reportId: string): void {
    const report = reports.get(reportId)
    if (!report) return
    for (const { mailId, mailboxId } of report.items) {
      const { chosen, instruction, translation } = memory.replyWork.get(mailId)
      if (chosen !== null || instruction || translation) memory.draftOwners.set(mailId, mailboxId)
      else memory.draftOwners.delete(mailId)
    }
    reports.delete(reportId)
  }

  function cacheReport(report: MailReport): boolean {
    if (report.items.some(({ mailboxId }) => disconnected.has(mailboxId))) return false
    releaseReport(report.reportId)
    reports.set(report.reportId, report)
    return true
  }

  function clearContent(): void {
    marks.abort()
    marks = new AbortController()
    marking.clear()
    markFailure = null
    // 同一编号下可能是多个邮箱的信。换一组在读记录，让旧请求既不能写回来，也不挡重读。
    reading = new Set()
    // 已写好的译文下次随正文读回来。只在跨页的请求还没结束时需要接着等。
    for (const id of bodies.keys()) {
      if (memory.replyWork.get(id).translation?.status === 'ready') {
        memory.replyWork.change(id, ({ translation: _translation, ...work }) => work)
      }
    }
    for (const id of reports.keys()) releaseReport(id)
    bodies.clear()
    reportFailure = null
    bodyFailure = null
  }

  async function readReport(reportId: string): Promise<void> {
    const batch = reading
    if (batch.has(reportId)) return
    batch.add(reportId)
    const result = await settle(api.getReport({ reportId }), '未能读取汇报，请重试')
    batch.delete(reportId)
    if (!isRunning || batch !== reading) return
    // 读的时候已经听到新的了，慢的这份不盖上去。
    if (result.ok) {
      if (!reports.has(reportId) && !cacheReport(result.data)) reportFailure = { id: reportId, message: '汇报内容已变化，请重新读取' }
    } else if (result.error.code === 'REPORT_NOT_FOUND' && memory.view.screen === 'report' && memory.view.reportId === reportId) memory.view = { ...memory.view, reportId: null }
    else reportFailure = { id: reportId, message: result.error.customerMessage }
    publish()
    readMissing()
  }

  async function readBody(mail: MailRef): Promise<void> {
    const { mailId } = mail
    const batch = reading
    if (batch.has(mailId)) return
    batch.add(mailId)
    const result = await settle(api.readMail(mail), '未能读取这封邮件，请重试')
    batch.delete(mailId)
    if (!isRunning || batch !== reading) return
    if (result.ok) bodies.set(mailId, result.data)
    else if (!bodies.has(mailId)) bodyFailure = { id: mailId, message: result.error.customerMessage }
    publish()
  }

  function forgetDisconnected(gone: ReadonlySet<string>): void {
    // 撤下可能带有旧邮箱摘要的浮条，其他邮箱未查看的提醒从新状态恢复。
    reminders.abort()
    memory.shownReminders.clear()
    for (const id of gone) disconnected.add(id)
    const { view } = memory
    if (view.screen === 'report' && view.mailId !== null) {
      const owner = mailboxOf(view.mailId)
      if (!owner || gone.has(owner)) memory.view = { ...view, mailId: null }
    }
    clearContent()
    for (const [id, owner] of memory.draftOwners) if (gone.has(owner)) memory.draftOwners.delete(id)
    memory.replyWork.retain(new Set(memory.draftOwners.keys()))
  }

  function takeState(next: MailAppState): void {
    readingState = undefined
    state = next
    stateFailure = null
    unconfirmedSetup = null
    if (next.mailboxes.length) connectionFailure = null
    if (!next.enabled && next.mailboxes.length) delete memory.addressDraft
    // 连接状态先落盘，随后清理有可能失败。收到状态就要清，不能等断开操作报成功。
    const gone = new Set(memory.connections.keys())
    for (const { mailboxId } of next.mailboxes) {
      gone.delete(mailboxId)
      disconnected.delete(mailboxId)
      if (!memory.connections.has(mailboxId)) memory.connections.set(mailboxId, { mailboxId })
    }
    if (gone.size > 0) {
      for (const id of gone) memory.connections.delete(id)
      forgetDisconnected(gone)
    }
    const listed = new Set(next.reports.map(({ reportId }) => reportId))
    for (const reportId of reports.keys()) if (!listed.has(reportId)) releaseReport(reportId)
    const { view } = memory
    // 看着的那份被新的一份顶掉了：跟到最新的，点开的信还在就接着看。
    if (view.screen === 'report' && view.reportId !== null && !listed.has(view.reportId)) memory.view = { ...view, reportId: null }
    // 设置读不出来时仍保留以前的汇报。真正全部断开后，晚到的提醒不能再露出摘要。
    if (!next.mailboxes.length && !next.settingsLost) reminders.abort()
    else if (reminders.signal.aborted) reminders = new AbortController()
    showReminders()
    publish()
    readMissing()
  }

  function takeReport(next: MailReport): void {
    const before = reports.get(next.reportId)
    if (!cacheReport(next)) return
    if (reportFailure?.id === next.reportId) reportFailure = null
    const mailId = shownMailId()
    const summaryOf = (report: MailReport | undefined) => report?.items.find((mail) => mail.mailId === mailId)?.summary
    publish()
    // 刚分析好的信多了一句引用，正文要重读一遍才标得出来。
    if (mailId !== null && bodies.has(mailId) && next.reportId === shownReportId() && summaryOf(before) !== summaryOf(next)) void readBody({ reportId: next.reportId, mailId })
    else readMissing()
  }

  /** 原汇报已清理、或正文已有缓存时，不会再发 readMail，需要单独回执。 */
  async function confirmReminder(reminderId: string, signal: AbortSignal): Promise<void> {
    // 浮条和正文可能同时确认同一封信。旧登录的回音不能放行新登录正在等的同名回执。
    if (signal.aborted || confirmingReminders.get(reminderId) === signal) return
    confirmingReminders.set(reminderId, signal)
    try {
      const result = await settle(api.getState({ seenReminderId: reminderId }))
      if (!result.ok && !signal.aborted) {
        memory.shownReminders.delete(reminderId)
        notify({ text: '没能保存查看记录，下次还会提醒' })
      }
    } finally {
      if (confirmingReminders.get(reminderId) === signal) confirmingReminders.delete(reminderId)
    }
  }

  function showReminders(): void {
    if (!state || reminders.signal.aborted) return
    // 消息里只有编号。等本次登录的邮件状态回来，仍待查看的才显示摘要。
    const id = reminderRequest?.take()
    const selected = id && state.reminders.find((item) => item.reminderId === id)
    const pending = new Set(state.reminders.map((item) => item.reminderId))
    for (const [key, withdraw] of queuedReminders) {
      // 从汇报里读过的撤下。主动点一条时让它排在最前，其余还在排队的接着显示。
      if (selected || !pending.has(key)) {
        withdraw()
        memory.shownReminders.delete(key)
      }
    }
    if (selected) {
      memory.shownReminders.delete(selected.reminderId)
      remind(selected)
    }
    for (const reminder of state.reminders) remind(reminder)
  }

  function remind({ reminderId, summary, dueDate, mail }: MailReminder): void {
    const { signal } = reminders
    if (signal.aborted || memory.shownReminders.has(reminderId)) return
    memory.shownReminders.add(reminderId)
    // 两封信即使摘要相同也各有一份监听。一起撤回时，尚未看完的下次进页再补。
    function until(remove: () => void) {
      queuedReminders.set(reminderId, remove)
      signal.addEventListener('abort', remove)
      return () => {
        queuedReminders.delete(reminderId)
        signal.removeEventListener('abort', remove)
        if (signal.aborted) memory.shownReminders.delete(reminderId)
      }
    }
    const notice = { important: true, until, signal }
    const text = `${summary}，${describeDay(dueDate).monthDay}到期`
    if (!mail) return notify({
      ...notice, text: `${text}。原汇报已清理，请到邮箱中查看`, actionLabel: '知道了',
      onAction: () => void confirmReminder(reminderId, signal),
    })
    notify({
      ...notice, text, actionLabel: '查看',
      onAction() {
        if (signal.aborted) return
        // 确认放弃编辑的这段时间，邮箱也可能已经断开或换了人。
        options.leave(() => {
          if (!signal.aborted) show({ screen: 'report', ...locate(mail) })
        })
      },
    })
  }

  async function readState(after?: 'connect' | 'disconnect'): Promise<void> {
    if (!isRunning) return
    // 进页面、连接和断开后的重读共用一个标记，较早的回音不能盖掉新状态。
    const request = Symbol()
    readingState = request
    const result = await settle(api.getState({ viewingMail: true }), '未能读取，请重试')
    if (!isRunning || readingState !== request) return
    readingState = undefined
    if (result.ok) takeState(result.data)
    else {
      // 连接可能已经成功。没读到新状态时只让客户重新读取，不让旧表单再连一次。
      if (after === 'connect' && !state?.mailboxes.length) {
        unconfirmedSetup = state
        state = null
      }
      // 断开的回音丢失，又读不到现状时先收起旧内容；确认断开后才丢草稿。
      if (after === 'disconnect') {
        reminders.abort()
        clearContent()
        state = null
      }
      stateFailure = result.error.customerMessage
      if (state?.cleanupNotice) notify({ text: stateFailure })
      publish()
    }
  }

  const connectionPage = {
    recheck: () => readState('connect'),
    finish(failure?: string) {
      // 旧表单的结果只在本页说明，不能排进全局提示队列，在下一次连接后才冒出来。
      connectionFailure = state?.mailboxes.length || unconfirmedSetup ? null : failure ?? null
      publish()
    },
  }

  function show(view: MailView): void {
    // 切到其他应用时不走这里；主动换邮箱、返回选邮箱或结束设置才放下原来的地址。
    delete memory.addressDraft
    memory.view = view
    bodyFailure = null
    markFailure = null
    publish()
    const mailId = snapshot.body?.mailId
    if (mailId && state?.reminders.some(({ reminderId }) => reminderId === mailId)) void confirmReminder(mailId, reminders.signal)
    readMissing()
  }

  function tell(result: Reply<unknown>): void {
    if (!result.ok && isRunning) notify({ text: result.error.customerMessage })
  }

  function enqueue(work: () => Promise<Reply<unknown>>): Promise<void> {
    saving = saving.then(async () => {
      const result = await work()
      if (!result.ok) saveFailures += 1
      tell(result)
    })
    return saving
  }

  function saveSettings(change: Omit<MailSettingsChange, 'expectedRevision'>): Promise<void> {
    const session = api
    return enqueue(async () => {
      for (let attempt = 0; ; attempt += 1) {
        if (!state || api !== session) return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: lostReply } }
        const result = await settle(api.updateSettings({ ...change, expectedRevision: state.settings.revision }))
        // 旧登录的回执仍要交给保存队列，不能用它覆盖续期后重新读到的设置。
        if (api !== session) return result
        if (result.ok) {
          if (!state) return result
          state = { ...state, settings: result.data }
          publish()
          return result
        }
        if (result.error.code !== 'SETTINGS_CHANGED' || attempt > 0) return result
        await readState()
      }
    })
  }

  /** 点的时候还在存的设置，存好了才发；没存成的（比如刚打开的过滤）不能当没事接着发。 */
  async function afterSaving<T>(work: () => Promise<Reply<T>>, lost: string, mailId?: string): Promise<Reply<T>> {
    const before = saveFailures
    const session = api
    const batch = reading
    const mailboxId = mailId === undefined ? undefined : mailboxOf(mailId)
    const owner = mailboxId === undefined ? undefined : memory.connections.get(mailboxId)
    // 同一邮箱重连后邮件编号可能相同，旧回信或译文不能放到新连接里。
    const current = () => owner ? !disconnected.has(owner.mailboxId) && memory.connections.get(owner.mailboxId) === owner : batch === reading
    let waited: Promise<void> | null = null
    while (waited !== saving) {
      waited = saving
      await waited
    }
    if (saveFailures !== before) return { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '设置未保存，本次未发送，请重试' } }
    if (api !== session || !current()) return { ok: false, error: { code: 'MAILBOX_NOT_FOUND', customerMessage: '邮箱连接已变化，本次未发送' } }
    const result = await settle(work(), lost)
    if (mailId !== undefined && !current()) return { ok: false, error: { code: 'MAILBOX_NOT_FOUND', customerMessage: '邮箱已断开，未保留本次结果，可能已扣费' } }
    return result
  }

  async function startRun<T>(work: () => Promise<Reply<T>>, reportId?: string): Promise<Reply<T>> {
    const batch = reading
    const result = await afterSaving(work, lostStart)
    if (!result.ok && result.isLost && isRunning && batch === reading) {
      // 开没开始以主进程为准，重新读一遍现状给客户看。
      if (reportId !== undefined) releaseReport(reportId)
      await readState()
      readMissing()
    }
    return result
  }

  async function begin(work: () => Promise<Reply<MailReport>>): Promise<Reply<MailReport>> {
    const batch = reading
    const result = await startRun(work)
    if (result.ok && isRunning && batch === reading) {
      if (!reports.has(result.data.reportId)) cacheReport(result.data)
      memory.view = latestView
      await readState()
    }
    return result
  }

  /** 点的时候那份汇报可能刚被新的一份顶掉，信还是同一封。 */
  function locate({ reportId, mailId }: MailRef): MailRef {
    if (!state || state.reports.some((report) => report.reportId === reportId)) return { reportId, mailId }
    const moved = [...reports.values()].find(({ items }) => items.some((mail) => mail.mailId === mailId))
    return { reportId: moved?.reportId ?? reportId, mailId }
  }

  async function changeMail(mail: MailRef, change: MailChange): Promise<Reply<MailReport>> {
    const batch = reading
    const result = await settle(api.changeMail({ ...locate(mail), change }))
    if (result.ok && isRunning && batch === reading) takeReport(result.data)
    return result
  }

  async function saveMark(mail: MailRef, change: Extract<MailChange, { kind: 'done' | 'important-sender' }>): Promise<MailMarkReceipt | null> {
    if (!isRunning || marking.has(mail.mailId)) return null
    const { view } = memory
    const { signal } = marks
    const target = locate(mail)
    marking.add(mail.mailId)
    markFailure = null
    publish()
    const result = await changeMail(target, change)
    // 换人、断开后又读到同一编号，旧操作不能替新操作解锁或弹出撤销。
    if (signal.aborted) return null
    marking.delete(mail.mailId)
    const sameView = memory.view === view && shownReportId() === target.reportId
    if (!result.ok) {
      const message = result.error.customerMessage
      // 操作原处直接显示，不能排在其他邮件的提醒和撤销按钮后面。
      if (sameView && (shownMailId() === target.mailId || (shownMailId() === null && change.kind === 'important-sender' && change.important))) {
        markFailure = { ...target, message }
      } else notify({ text: message, signal })
    }
    publish()
    return result.ok ? { sameView, signal } : null
  }

  const actions: MailActions = {
    clearConnectionFailure() {
      if (connectionFailure === null) return
      connectionFailure = null
      publish()
    },
    rememberAddress(address) {
      if (!isRunning || memory.view.screen !== 'setup' || memory.view.step !== 'credential') return
      if (address) memory.addressDraft = address
      else delete memory.addressDraft
    },
    async connect(input) {
      if (memory.connecting) return { error: '正在连接，请稍候' }
      if (!state) return { error: '请先重新读取邮箱状态' }
      const first = !state.enabled && state.mailboxes.length === 0
      const form = memory.view
      if (first) {
        connectionFailure = null
        memory.connecting = input.providerId
        publish()
      }
      const session = api
      const result = await settle(session.connectMailbox(input))
      if (result.ok && memory.view === form) delete memory.addressDraft
      if (first) {
        // 旧表单已经离开时，交给同一账号当前打开的页面重读。失败也不要标红后来填的内容。
        if (result.ok || result.isLost || result.error.code === 'MAILBOX_ALREADY_CONNECTED') await memory.connectionPage?.recheck()
        memory.connecting = null
        const failure = !result.ok && (!isRunning || api !== session || memory.view !== form) ? result.error.customerMessage : undefined
        memory.connectionPage?.finish(failure)
      }
      if (!result.ok) {
        const { code, customerMessage } = result.error
        return { error: customerMessage, ...(code === 'INVALID_INPUT' ? { field: 'address' } : code === 'CREDENTIAL_REJECTED' ? { field: 'credential' } : {}) }
      }
      if (!first && isRunning) await readState()
      return { data: null }
    },
    async disconnect(mailboxId) {
      const connection = memory.connections.get(mailboxId)
      const session = api
      const result = await settle(session.disconnectMailbox({ mailboxId }))
      if (connection && memory.connections.get(mailboxId) === connection) {
        if (isRunning && session !== api) await readState('disconnect')
        else if (result.ok && isRunning) takeState(result.data)
        else if (result.ok) forgetDisconnected(new Set([mailboxId]))
        else if (isRunning) await readState('disconnect')
      }
      return result.ok ? { data: null } : { error: result.error.customerMessage }
    },
    openWebmail(providerId, page) { void settle(api.openWebmail({ providerId, page })).then(tell) },
    async copy(text) {
      try {
        await options.writeClipboard(text)
        return true
      } catch {
        return false
      }
    },
    setDailyTime: (dailyTime) => saveSettings({ dailyTime }),
    setAiFamily(aiFamily) { void saveSettings({ aiFamily }) },
    // 改成会发给 AI 的，页面已经让客户确认过。
    setFiltered(category, filtered) { void saveSettings({ filtered: { [category]: filtered }, ...(filtered ? {} : { allowConfirmed: [category] }) }) },
    setSenderBlocked(senderId, blocked) {
      const session = api
      void enqueue(async () => {
        const batch = reading
        const result = await settle(session.setSenderBlocked({ senderId, blocked }))
        if (result.ok && state && session === api && batch === reading) {
          state = { ...state, frequentSenders: result.data }
          publish()
        }
        return result
      })
    },
    setKeywords: (blockedKeywords) => saveSettings({ blockedKeywords }),
    async acceptAndStart(aiFamily) {
      const result = await begin(() => api.acceptAndStart({ clientRequestId: crypto.randomUUID(), aiFamily }))
      return result.ok ? { data: null } : { error: result.error.customerMessage }
    },
    runNow() { void begin(() => api.runNow({ clientRequestId: crypto.randomUUID() })).then(tell) },
    rerun(reportId, aiFamily) {
      const batch = reading
      const isSwitched = reports.get(reportId)?.aiFamily !== aiFamily
      void startRun(() => api.rerun({ reportId, aiFamily, clientRequestId: crypto.randomUUID(), ...(isSwitched ? { switchConfirmed: true as const } : {}) }), reportId).then((result) => {
        if (result.ok && isRunning && batch === reading && !reports.has(reportId)) takeReport(result.data)
        tell(result)
      })
    },
    recharge: options.openRecharge,
    reloadReport() {
      reportFailure = null
      publish()
      readMissing()
    },
    reloadMail() {
      bodyFailure = null
      publish()
      readMissing()
    },
    setDone: (mail, done) => saveMark(mail, { kind: 'done', done }),
    setBucket(mail, bucket) { void changeMail(mail, { kind: 'bucket', bucket }).then(tell) },
    setImportant: (mail, important) => saveMark(mail, { kind: 'important-sender', important }),
    async setReminder(mail, on) {
      const result = await changeMail(mail, { kind: 'reminder', on })
      return result.ok ? { data: null } : { error: result.error.customerMessage }
    },
    draftReply: async (mail, source) => toAction(await afterSaving(() => api.draftReply({ ...locate(mail), source }), lostAnswer, mail.mailId)),
    async translate(mail) {
      const result = await afterSaving(() => api.translateMail(locate(mail)), lostAnswer, mail.mailId)
      const body = bodies.get(mail.mailId)
      if (result.ok && body) {
        bodies.set(mail.mailId, { ...body, translation: result.data })
        publish()
      }
      return toAction(result)
    },
  }

  return {
    actions,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    show,
    reloadState() {
      stateFailure = null
      publish()
      void readState()
    },
    start(session = api, request) {
      // 续期重读时只保留首次设置里还没提交的表单。两格输入仍由组件自己保管，
      // 不进跨页记忆。已提交的表单照旧卸载，连接进度由同一账号的 memory 接着管。
      const { view, connecting } = memory
      const setup = state ?? unconfirmedSetup
      unconfirmedSetup = view.screen === 'setup' && view.from === 'setup' && view.step === 'credential'
        && !connecting && setup && !setup.enabled && !setup.mailboxes.length ? setup : null
      state = null
      stateFailure = null
      connectionFailure = null
      publish()
      if (!session) return () => undefined
      api = session
      isRunning = true
      reminderRequest = request
      const stopWatching = request?.watch(showReminders)
      memory.connectionPage = connectionPage
      const unsubscribe = api.subscribe((event) => {
        if (!isRunning || api !== session) return
        if (event.type === 'state') takeState(event.state)
        else if (event.type === 'report') takeReport(event.report)
        else remind(event.reminder)
      })
      void readState()
      return () => {
        if (!isRunning) return
        isRunning = false
        stopWatching?.()
        reminderRequest = undefined
        // 同一页续期会立即换一份接口重新订阅，这种情况不应给旧登录多发一次离页请求。
        queueMicrotask(() => {
          if (!memory.connectionPage) void settle(session.getState({ viewingMail: false }))
        })
        reminders.abort()
        // 结果不明时只能在本页重新核对，离开后不复用未确认的表单。
        if (unconfirmedSetup) delete memory.addressDraft
        readingState = undefined
        if (memory.connectionPage === connectionPage) delete memory.connectionPage
        unsubscribe()
        clearContent()
      }
    },
  }
}
