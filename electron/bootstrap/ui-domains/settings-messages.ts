import type { AppSettings, AppSettingsUpdate } from '../../app-settings'
import type { RemoteAutoStartNotice } from '../../codex-remote-service'
import type { SourceMessage, SourceMessages } from '../../message-center/types'
import type { CodexPayloadNotice, CodexPayloadNoticeKind, ToolRouteRestartHint } from '../../running-tools'

export interface SettingsMessagesOptions {
  remoteNotice?: { pending(): Promise<boolean>; markRead(): Promise<void> }
  readStored(): AppSettings
  updateStored(update: AppSettingsUpdate): Promise<unknown>
  /** 匿名使用统计这会儿发不发。读不到给 null，先不说。 */
  readUsageSharing(): boolean | null
}

export interface SettingsMessages extends SourceMessages {
  setRemoteNotice(notice: RemoteAutoStartNotice | null, platform: NodeJS.Platform): void
  /** 设置改了，或者线路、Codex 那边有话要说了。 */
  refresh(): void
  /** 换了人：上一个人那时要重开什么，不留给下一个人。 */
  forget(hadAccount?: boolean): void
  dispose(): void
}

type SendingRecord = Pick<AppSettings, 'crashReporting' | 'crashReportingNoticeShown' | 'usageStatsNoticeShown'>

interface UntoldSending {
  readonly errors: boolean
  readonly usage: boolean
}

/** 默认会往外发、还没跟客户说过的。经典界面里说过的、客户已经关掉的不算。 */
export function resolveUntoldSending(stored: SendingRecord, usageSharing: boolean | null): UntoldSending | null {
  const errors = stored.crashReporting !== false && stored.crashReportingNoticeShown !== true
  const usage = usageSharing === true && stored.usageStatsNoticeShown !== true
  return errors || usage ? { errors, usage } : null
}

export function describeSending({ errors, usage }: UntoldSending): SourceMessage {
  return {
    key: `sending:${errors && usage ? 'both' : errors ? 'errors' : 'usage'}`,
    category: 'announcement',
    // 小面板里一行只放得下十几个字，要紧的写在前面。
    title: errors && usage ? '会自动发送错误报告和匿名使用统计' : errors ? '出错时会自动发送错误报告' : '会自动发送匿名使用统计',
    detail: '不含对话、文件、账号和 API Key，可在设置中关闭',
    at: null,
    target: { kind: 'settings', section: 'privacy' },
  }
}

/** 换了线路以后，开着的哪几样要重开才走新线路。只有编辑器里可能开着的，不弹桌面通知。 */
export function describeRestart(hint: ToolRouteRestartHint): SourceMessage | null {
  const running = [
    ...(hint.codex?.cli ? ['Codex（命令行）'] : []),
    ...(hint.codex?.desktop ? [hint.codex.desktop === 'darwin' ? 'Codex 桌面端（按 ⌘Q 退出）' : 'Codex 桌面端'] : []),
    ...(hint.grok === 'running' ? ['Grok'] : []),
  ]
  const payload = hint.cause === 'payload-too-large'
  const detail = running.length > 0 ? `请退出并重新打开 ${running.join('、')}`
    : hint.codex ? '编辑器里的 Codex 需要重新加载窗口'
      : hint.grok ? '如果 Grok 还开着，请退出后重新打开' : null
  if (!detail) return null
  return {
    key: `restart:${hint.id}`,
    category: 'waiting',
    title: payload ? 'Codex 有个对话太大，已切换到线路 2' : '当前线路连不上，已切换到另一条',
    detail,
    at: new Date(hint.id).toISOString(),
    target: { kind: 'page', page: 'agents' },
    // 对话太大那种，主进程已经自己弹过一条。
    ...(payload || running.length === 0 ? { quiet: true as const } : {}),
  }
}

const payloadTexts: Readonly<Record<CodexPayloadNoticeKind, Pick<SourceMessage, 'title' | 'detail'>>> = {
  nearing: { title: 'Codex 有个对话快到线路 1 的上限了', detail: '建议做完当前任务后新建对话，超过 100 MB 就发不出去' },
  locked: { title: 'Codex 有个对话太大，发不出去', detail: '请新建对话继续。设置里只用线路 1，所以没有自动切换' },
  unreachable: { title: 'Codex 有个对话太大，发不出去', detail: '请新建对话继续。线路 2 现在也连不上，没能自动切换' },
  unfollowed: { title: 'Codex 有个对话太大，发不出去', detail: '请新建对话继续，压缩对话没有用' },
  'too-large': { title: 'Codex 有个对话太大，发不出去', detail: '请新建对话继续，压缩对话没有用' },
}

export function describePayload({ id, kind }: CodexPayloadNotice): SourceMessage {
  return {
    ...payloadTexts[kind],
    key: `payload:${id}`,
    category: 'waiting',
    at: new Date(id).toISOString(),
    target: { kind: 'settings', section: 'network' },
    quiet: true,
  }
}

function describeRemote({ kind, at }: RemoteAutoStartNotice, platform: NodeJS.Platform): SourceMessage {
  const icon = platform === 'darwin' ? '顶部菜单栏图标' : platform === 'win32' ? '右下角图标' : '系统托盘图标'
  return {
    key: `remote:${kind}:${at}`,
    category: 'announcement',
    title: kind === 'opened' ? '手机遥控已打开' : '手机遥控已关闭',
    detail: kind === 'opened' ? `可以在${icon}里关掉` : '设置未能保存，下次打开星芒时可能自动连接',
    at: new Date(at).toISOString(),
    target: { kind: 'notice' },
  }
}

const remotePaused: SourceMessage = {
  key: 'remote-paused', category: 'announcement', title: '手机遥控在这个版本暂时不可用',
  detail: '原来的绑定都还在', at: null, target: { kind: 'notice' },
}

/** 设置这一块要客户知道的：默认往外发什么、换了线路要重开哪几样、旧版的遥控是否暂停。 */
export function createSettingsMessages({ readStored, updateStored, readUsageSharing, remoteNotice }: SettingsMessagesOptions): SettingsMessages {
  const listeners = new Set<(messages: readonly SourceMessage[] | null) => void>()
  let remotePending: boolean | undefined
  let readingRemote: Promise<void> | undefined
  /** 告知那一条看过以后，这次打开里还留着给客户再看；别的看过就收起来。 */
  let told: SourceMessage | null = null
  const handled = new Set<string>()
  let restart: ToolRouteRestartHint | null = null
  let payload: SourceMessage | null = null
  let remote: SourceMessage | null = null

  function collect(): readonly SourceMessage[] {
    const stored = readStored()
    // 主进程只留半小时；客户没看过的，这次打开里一直留着。
    if (stored.toolRouteRestartHint && describeRestart(stored.toolRouteRestartHint)) restart = stored.toolRouteRestartHint
    if (stored.codexPayloadNotice) payload = describePayload(stored.codexPayloadNotice)
    // 客户关掉这类提醒以后，已经列出来的也收起来。对话太大换线那种不归这个开关管，跟主进程一致。
    const reminds = stored.toolRouteRestartHints !== false || restart?.cause === 'payload-too-large'
    const untold = resolveUntoldSending(stored, readUsageSharing())
    const sending = untold ? { ...describeSending(untold), read: false } : told
    return [
      ...(sending ? [sending] : []),
      ...(remote ? [{ ...remote, read: handled.has(remote.key) }] : []),
      ...(remotePending ? [{ ...remotePaused, read: false }] : []),
      ...[restart && reminds ? describeRestart(restart) : null, payload].flatMap((message) => (message && !handled.has(message.key) ? [{ ...message, read: false }] : [])),
    ]
  }

  function refresh(): void {
    if (listeners.size === 0) return
    // 旧设置还没读完时，交给消息中心合并重读，不能拿少了一条的快照盖掉第一次读取。
    const messages = remoteNotice && remotePending === undefined ? null : collect()
    for (const listener of listeners) listener(messages)
  }

  return {
    async read() {
      // 旧设置暂时读不到也不耽误别的消息。等下次刷新再试，不当作已告知。
      if (remoteNotice && remotePending === undefined) {
        readingRemote ??= remoteNotice.pending()
          .then((pending) => { remotePending = pending }, () => undefined)
          .finally(() => { readingRemote = undefined })
        await readingRemote
      }
      return collect()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async markRead(keys) {
      if (remoteNotice && remotePending && keys.includes(remotePaused.key)) {
        await remoteNotice.markRead()
        remotePending = false
      }
      const untold = resolveUntoldSending(readStored(), readUsageSharing())
      const sending = untold && describeSending(untold)
      if (untold && sending && keys.includes(sending.key)) {
        await updateStored({
          version: 2,
          ...(untold.errors ? { crashReportingNoticeShown: true } : {}),
          ...(untold.usage ? { usageStatsNoticeShown: true } : {}),
        })
        told = { ...sending, read: true }
      }
      for (const key of keys) handled.add(key)
    },
    refresh,
    setRemoteNotice(notice, platform) {
      remote = notice ? describeRemote(notice, platform) : null
      refresh()
    },
    forget(hadAccount = true) {
      // 开机自动连接可能早于第一次恢复登录。真正离开一个账号时才收走。
      if (hadAccount) remote = null
      restart = null
      // 对话太大那条主进程不分账号，半小时内一直给；记成说过了，不会再读回来给下一个人看。
      const { codexPayloadNotice } = readStored()
      if (codexPayloadNotice) handled.add(describePayload(codexPayloadNotice).key)
      if (payload) handled.add(payload.key)
      payload = null
    },
    dispose: () => listeners.clear(),
  }
}
