import type {
  MailAppState, MailBody, MailDomainService, MailProviderId, MailRef, MailReminder, MailReport, MailSettingsChange,
} from '../../../core/mail-contract'
import { describeDay } from '../../pages/mail/mail-view'
import { createReplyWorkStore, type ReplyWorkStore } from '../../pages/mail/reply-work'
import type { ActionResult, MailActions, MailView } from '../../pages/mail/types'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApi } from '../bridge'

export type MailApi = UiDomainApi<MailDomainService>

/** 换一页再回来还在的那些：停在哪一屏、写到一半的回信。换了人就是另一份。 */
export interface MailPageMemory {
  view: MailView
  readonly replyWork: ReplyWorkStore
  /** 首次连接跨页、跨登录续期。只记哪家在等，不存邮箱地址和授权码。 */
  connecting: MailProviderId | null
  connectionPage?: {
    recheck(): Promise<void>
    finish(failure?: string): void
  }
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
  readonly body: MailBody | null
  readonly bodyFailure: string | null
}

export interface MailControllerOptions {
  readonly api: MailApi
  readonly memory: MailPageMemory
  /** 提醒过的编号，同一条只说一次。 */
  readonly shownReminders: Set<string>
  readonly pasteKeys: string
  readonly readClipboard: () => Promise<string>
  readonly writeClipboard: (text: string) => Promise<void>
  notify(message: ToastMessage): void
  openRecharge(): void
}

export interface MailController {
  readonly actions: MailActions
  getSnapshot(): MailSnapshot
  subscribe(listener: () => void): () => void
  show(view: MailView): void
  reloadState(): void
  /** 开始听变化、读一次现状；返回停下来的办法。 */
  start(): () => void
}

/** `isLost`：没收到主进程的回音，做没做成不知道。主进程自己说没做的不带它。 */
type Reply<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: { readonly code: string; readonly customerMessage: string }; readonly isLost?: true }

const latestView: MailView = { screen: 'report', reportId: null, mailId: null }
const lostReply = '操作未完成，请重试'
/** 会花钱的几个不能叫客户重试：可能已经开始了，再点一次就多扣一次。 */
const lostStart = '未能确认是否已开始，请先查看汇报'
const lostAnswer = '未收到结果，可能已扣费。再次点击将重新发送并扣费。'

export function createMailPageMemory(): MailPageMemory {
  return { view: latestView, replyWork: createReplyWorkStore(), connecting: null }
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
  const { api, memory, notify } = options
  const listeners = new Set<() => void>()
  const reports = new Map<string, MailReport>()
  const bodies = new Map<string, MailBody>()
  const reading = new Set<string>()
  let isRunning = false
  let readingState: symbol | undefined
  let state: MailAppState | null = null
  let stateFailure: string | null = null
  let unconfirmedSetup: MailAppState | null = null
  let connectionFailure: string | null = null
  let reportFailure: { readonly id: string; readonly message: string } | null = null
  let bodyFailure: { readonly id: string; readonly message: string } | null = null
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
    return {
      state, stateFailure, unconfirmedSetup, connectionFailure, view: memory.view, connecting: memory.connecting,
      report: reportId === null ? null : reports.get(reportId) ?? null,
      reportFailure: reportFailure?.id === reportId ? reportFailure?.message ?? null : null,
      body: mailId === null ? null : bodies.get(mailId) ?? null,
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
    if (!reports.has(reportId) && reportFailure?.id !== reportId) void readReport(reportId)
    else if (mailId !== null && reports.has(reportId) && !bodies.has(mailId) && bodyFailure?.id !== mailId) void readBody({ reportId, mailId })
  }

  async function readReport(reportId: string): Promise<void> {
    if (reading.has(reportId)) return
    reading.add(reportId)
    const result = await settle(api.getReport({ reportId }), '未能读取汇报，请重试')
    reading.delete(reportId)
    if (!isRunning) return
    // 读的时候已经听到新的了，慢的这份不盖上去。
    if (result.ok) {
      if (!reports.has(reportId)) reports.set(reportId, result.data)
    } else if (result.error.code === 'REPORT_NOT_FOUND' && memory.view.screen === 'report' && memory.view.reportId === reportId) memory.view = { ...memory.view, reportId: null }
    else reportFailure = { id: reportId, message: result.error.customerMessage }
    publish()
    readMissing()
  }

  async function readBody(mail: MailRef): Promise<void> {
    const { mailId } = mail
    if (reading.has(mailId)) return
    reading.add(mailId)
    const result = await settle(api.readMail(mail), '未能读取这封邮件，请重试')
    reading.delete(mailId)
    if (!isRunning) return
    if (result.ok) bodies.set(mailId, result.data)
    else if (!bodies.has(mailId)) bodyFailure = { id: mailId, message: result.error.customerMessage }
    publish()
  }

  function takeState(next: MailAppState): void {
    readingState = undefined
    state = next
    stateFailure = null
    unconfirmedSetup = null
    if (next.mailboxes.length) connectionFailure = null
    const listed = new Set(next.reports.map(({ reportId }) => reportId))
    for (const reportId of reports.keys()) if (!listed.has(reportId)) reports.delete(reportId)
    const { view } = memory
    // 看着的那份被新的一份顶掉了：跟到最新的，点开的信还在就接着看。
    if (view.screen === 'report' && view.reportId !== null && !listed.has(view.reportId)) memory.view = { ...view, reportId: null }
    for (const reminder of next.reminders) remind(reminder)
    publish()
    readMissing()
  }

  function takeReport(next: MailReport): void {
    const before = reports.get(next.reportId)
    reports.set(next.reportId, next)
    if (reportFailure?.id === next.reportId) reportFailure = null
    const mailId = shownMailId()
    const summaryOf = (report: MailReport | undefined) => report?.items.find((mail) => mail.mailId === mailId)?.summary
    publish()
    // 刚分析好的信多了一句引用，正文要重读一遍才标得出来。
    if (mailId !== null && bodies.has(mailId) && next.reportId === shownReportId() && summaryOf(before) !== summaryOf(next)) void readBody({ reportId: next.reportId, mailId })
    else readMissing()
  }

  function remind({ reminderId, summary, dueDate, mail }: MailReminder): void {
    if (options.shownReminders.has(reminderId)) return
    options.shownReminders.add(reminderId)
    const text = `${summary}，${describeDay(dueDate).monthDay}到期`
    if (mail) notify({ text, actionLabel: '查看', onAction: () => { show({ screen: 'report', ...mail }) } })
    else notify({ text: `${text}。原汇报已清理，请到邮箱中查看` })
  }

  async function readState(afterConnection = false): Promise<void> {
    // 进页面时的读取可能比连接后的重读更晚回来，不能把已连接的邮箱盖掉。
    const request = Symbol()
    readingState = request
    const result = await settle(api.getState(), '未能读取，请重试')
    if (!isRunning || readingState !== request) return
    readingState = undefined
    if (result.ok) takeState(result.data)
    else {
      // 连接可能已经成功。没读到新状态时只让客户重新读取，不让旧表单再连一次。
      if (afterConnection && !state?.mailboxes.length) {
        unconfirmedSetup = state
        state = null
      }
      stateFailure = result.error.customerMessage
      publish()
    }
  }

  const connectionPage = {
    recheck: () => readState(true),
    finish(failure?: string) {
      // 旧表单的结果只在本页说明，不能排进全局提示队列，在下一次连接后才冒出来。
      connectionFailure = state?.mailboxes.length || unconfirmedSetup ? null : failure ?? null
      publish()
    },
  }

  function show(view: MailView): void {
    memory.view = view
    bodyFailure = null
    publish()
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
    return enqueue(async () => {
      for (let attempt = 0; ; attempt += 1) {
        if (!state) return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: lostReply } }
        const result = await settle(api.updateSettings({ ...change, expectedRevision: state.settings.revision }))
        if (result.ok) {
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
  async function afterSaving<T>(work: () => Promise<Reply<T>>, lost: string): Promise<Reply<T>> {
    const before = saveFailures
    let waited: Promise<void> | null = null
    while (waited !== saving) {
      waited = saving
      await waited
    }
    if (saveFailures !== before) return { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '设置未保存，本次未发送，请重试' } }
    return settle(work(), lost)
  }

  async function startRun<T>(work: () => Promise<Reply<T>>, reportId?: string): Promise<Reply<T>> {
    const result = await afterSaving(work, lostStart)
    if (!result.ok && result.isLost && isRunning) {
      // 开没开始以主进程为准，重新读一遍现状给客户看。
      if (reportId !== undefined) reports.delete(reportId)
      await readState()
      readMissing()
    }
    return result
  }

  async function begin(work: () => Promise<Reply<MailReport>>): Promise<Reply<MailReport>> {
    const result = await startRun(work)
    if (result.ok && isRunning) {
      if (!reports.has(result.data.reportId)) reports.set(result.data.reportId, result.data)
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

  async function changeMail(mail: MailRef, change: Parameters<MailApi['changeMail']>[0]['change']): Promise<Reply<MailReport>> {
    const result = await settle(api.changeMail({ ...locate(mail), change }))
    if (result.ok && isRunning) takeReport(result.data)
    return result
  }

  const actions: MailActions = {
    clearConnectionFailure() {
      if (connectionFailure === null) return
      connectionFailure = null
      publish()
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
      const result = await settle(api.connectMailbox(input))
      if (first) {
        // 旧表单已经离开时，交给同一账号当前打开的页面重读。失败也不要标红后来填的内容。
        if (result.ok || result.isLost || result.error.code === 'MAILBOX_ALREADY_CONNECTED') await memory.connectionPage?.recheck()
        memory.connecting = null
        const failure = !result.ok && (!isRunning || memory.view !== form) ? result.error.customerMessage : undefined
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
      const result = await settle(api.disconnectMailbox({ mailboxId }))
      if (!result.ok) return { error: result.error.customerMessage }
      memory.replyWork.retain(new Set([...reports.values()].flatMap(({ items }) => items.filter((mail) => mail.mailboxId !== mailboxId).map((mail) => mail.mailId))))
      reports.clear()
      bodies.clear()
      if (isRunning) takeState(result.data)
      return { data: null }
    },
    async readClipboard() {
      try {
        const text = await options.readClipboard()
        if (text) return text
      } catch {
        // 主窗口不放开读剪贴板：放开了，界面随时能看到客户复制过的密码。
      }
      notify({ text: `请按 ${options.pasteKeys} 粘贴` })
      return ''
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
      void enqueue(async () => {
        const result = await settle(api.setSenderBlocked({ senderId, blocked }))
        if (result.ok && state) {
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
      const isSwitched = reports.get(reportId)?.aiFamily !== aiFamily
      void startRun(() => api.rerun({ reportId, aiFamily, clientRequestId: crypto.randomUUID(), ...(isSwitched ? { switchConfirmed: true as const } : {}) }), reportId).then((result) => {
        if (result.ok && isRunning && !reports.has(reportId)) takeReport(result.data)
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
    setDone(mail, done) { void changeMail(mail, { kind: 'done', done }).then(tell) },
    setBucket(mail, bucket) { void changeMail(mail, { kind: 'bucket', bucket }).then(tell) },
    setImportant(mail, important) { void changeMail(mail, { kind: 'important-sender', important }).then(tell) },
    async setReminder(mail, on) {
      const result = await changeMail(mail, { kind: 'reminder', on })
      return result.ok ? { data: null } : { error: result.error.customerMessage }
    },
    draftReply: async (mail, source) => toAction(await afterSaving(() => api.draftReply({ ...locate(mail), source }), lostAnswer)),
    async translate(mail) {
      const result = await afterSaving(() => api.translateMail(locate(mail)), lostAnswer)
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
    start() {
      isRunning = true
      memory.connectionPage = connectionPage
      const unsubscribe = api.subscribe((event) => {
        if (!isRunning) return
        if (event.type === 'state') {
          takeState(event.state)
        } else if (event.type === 'report') takeReport(event.report)
        else remind(event.reminder)
      })
      void readState()
      return () => {
        isRunning = false
        readingState = undefined
        if (memory.connectionPage === connectionPage) delete memory.connectionPage
        unsubscribe()
      }
    },
  }
}
