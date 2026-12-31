import type { HostedChatError, HostedChatEvent, HostedChatImage, HostedChatPort, HostedChatProviderId, HostedChatResult } from '../native-chat/internal/types'
import { conversationTooLargeMessage } from '../native-chat/types'
import { deepSeekOffMessage } from '../remote-features'
import { CHAT_MODEL_UNAVAILABLE_MESSAGE } from '../ui-bridge/core/chat-contract'
import type { ChatActivityKind, ChatInteractiveResponseInput, ChatMessageAttachmentInput, ChatProviderAvailability } from '../ui-bridge/core/chat-contract'
import { assertImageBytes } from './inputs'
import type { GroupChatConversationInput, GroupChatPort, GroupChatSendOutcome, GroupChatTurnEvent } from './port'
import { GroupChatError, type GroupChatErrorCode, type GroupChatLease } from './types'

/**
 * 群聊跟对话服务之间的转接：两边的说法对上，不加自己的主意。发送只转一次，说不准的原样说说不准。
 * 每一轮都用「每次写文件、运行命令都先问」，哪些可以直接答应由群聊自己核对（write-permission.ts）。
 */
export interface HostedGroupChatPortOptions {
  readonly port: HostedChatPort
  /** 按编号取客户加的图片，只取这个账号自己的。取不到就抛错，这一轮不发。 */
  readImage(lease: GroupChatLease, attachmentId: string): Promise<HostedChatImage>
}

const providerIds: readonly HostedChatProviderId[] = ['dsh', 'codex', 'claude']

const unavailableLabels: Readonly<Record<Exclude<ChatProviderAvailability, 'ready'>, string>> = {
  'not-installed': '未安装',
  'not-configured': '未配置',
  'unsupported-on-platform': '不支持此系统',
  unavailable: '暂不可用',
}

const activityLabels: Readonly<Partial<Record<ChatActivityKind, string>>> = {
  thinking: '思考中',
  'read-file': '正在读取文件',
  'list-directory': '正在查看文件夹',
  search: '正在搜索',
  command: '正在运行命令',
  'edit-file': '正在编辑文件',
  web: '正在查阅网页',
}

const lostAccount: ReadonlySet<string> = new Set(['UNAUTHENTICATED', 'ACCOUNT_SWITCHED'])

function isProviderId(value: string): value is HostedChatProviderId {
  return providerIds.some((id) => id === value)
}

function toError(error: HostedChatError, fallback: GroupChatErrorCode): GroupChatError {
  const code = lostAccount.has(error.code) ? error.code as GroupChatErrorCode : fallback
  return new GroupChatError(code, inGroup(error).customerMessage)
}

function inGroup(error: HostedChatError, mayHaveBeenCharged = false): HostedChatError {
  if (error.code === 'MODEL_UNAVAILABLE' || error.code === 'MODEL_TEMPORARILY_UNAVAILABLE') {
    const customerMessage = mayHaveBeenCharged ? `${CHAT_MODEL_UNAVAILABLE_MESSAGE}。这次可能已扣费，请先核对用量` : CHAT_MODEL_UNAVAILABLE_MESSAGE
    return { ...error, customerMessage }
  }
  // 对话服务说的是“新建对话”。群聊里没有这一步，要换成新建群聊。
  return error.customerMessage === conversationTooLargeMessage
    ? { ...error, customerMessage: '群聊里的图片或内容太多，该 AI 已无法继续回答。请新建群聊继续。' } : error
}

function unwrap<TData>(result: HostedChatResult<TData>, fallback: GroupChatErrorCode): TData {
  if (!result.ok) throw toError(result.error, fallback)
  return result.data
}

type EndEvent = Extract<GroupChatTurnEvent, { type: 'completed' | 'stopped' | 'failed' }>

export function createHostedGroupChatPort({ port, readImage }: HostedGroupChatPortOptions): GroupChatPort & { dispose(): void } {
  const listeners = new Set<(event: GroupChatTurnEvent) => void>()
  /** 这次打开以后开过、接上过的对话。别的要先接上才能发；没接上过的也就没有工具在跑。 */
  const ready = new Set<string>()
  /** 工具说做完了，却没能确认已经关掉、可能还在写文件的。先压着不说做完，关掉了再说。 */
  const held = new Map<string, EndEvent>()
  /** 还没交出去的那几轮：正在接上对话、读图片。 */
  const preparing = new Map<AbortController, string>()

  /**
   * 叫停、换账号、准备退出都要让还没交出去的作罢。对话那边不知道有它们，停不到；
   * 不作罢的话，图片读完了会自己发出去，扣了钱，界面上写的却是已停止。返回有没有这样的一轮。
   */
  function abandon(conversationId?: string): boolean {
    const own = [...preparing].filter(([, id]) => conversationId === undefined || id === conversationId)
    for (const [controller] of own) controller.abort()
    return own.length > 0
  }

  function emit(event: GroupChatTurnEvent): void {
    for (const listener of listeners) listener(event)
  }

  function release(conversationId: string): void {
    const event = held.get(conversationId)
    if (!event) return
    held.delete(conversationId)
    emit(event)
  }

  async function ensureReady({ lease, conversationId, folderPath }: GroupChatConversationInput): Promise<HostedChatResult<unknown>> {
    if (ready.has(conversationId)) return { ok: true, data: null }
    const result = await port.resume({ lease, conversationId, projectPath: folderPath })
    if (result.ok) ready.add(conversationId)
    return result
  }

  /** 停下或放开。closed 只在确实关掉了、或本来就没有打开过时为 true。 */
  async function halt(action: 'stop' | 'close', { lease, conversationId }: GroupChatConversationInput): Promise<{ closed: boolean }> {
    if (!ready.has(conversationId) && !held.has(conversationId)) return { closed: true }
    const result = await port[action]({ lease, conversationId })
    const closed = result.ok ? result.data.toolClosed : result.error.code === 'CONVERSATION_NOT_FOUND'
    if (closed) {
      if (action === 'close') ready.delete(conversationId)
      release(conversationId)
    }
    return { closed }
  }

  function end(event: EndEvent, toolClosed: boolean): void {
    if (toolClosed) {
      held.delete(event.conversationId)
      emit(event)
      return
    }
    // 还在算忙。客户点停止会再关一次，关掉了再把这一轮的结果交出去。
    held.set(event.conversationId, event)
    emit({
      type: 'activity', conversationId: event.conversationId, turnId: event.turnId, label: '等待退出',
      ...(event.type !== 'completed' && event.sendUnconfirmed ? { sendUnconfirmed: true as const } : {}),
    })
  }

  function forward(event: HostedChatEvent): void {
    if (event.type === 'account-reset') {
      // 上一次登录的都已经停下。没确认关掉的留着，换回来还要再关。
      ready.clear()
      abandon()
      return
    }
    const { conversationId, turnId } = event
    const turn = { conversationId, turnId }
    switch (event.type) {
      case 'turn-started':
      case 'reasoning':
        return
      case 'text':
        return emit({ ...turn, type: 'text', delta: event.delta })
      case 'step': {
        const { activity } = event.message
        const label = activity?.status === 'running' ? activityLabels[activity.kind] : undefined
        if (label) emit({ ...turn, type: 'activity', label })
        return
      }
      case 'approval-opened': {
        const { approval } = event.request
        // 越界的写入没有可放行的完整路径。移动文件时甚至不能列文件名，只留了越界提示。
        const outsideWrite = approval.kind === 'edit-file' && (approval.files.some((file) => file.outsideProjectFolder)
          || approval.showCommandReasons.some((reason) => reason.code === 'outside-project-folder'))
        return emit({
          ...turn,
          type: 'request-opened',
          request: event.request,
          outsideWrite,
          writeTargets: !outsideWrite && approval.kind === 'edit-file' && approval.complete && event.writeTargets
            ? { paths: event.writeTargets.map((target) => target.absolutePath) } : null,
        })
      }
      case 'question-opened':
        return emit({ ...turn, type: 'request-opened', request: event.request, writeTargets: null })
      case 'request-closed':
        return emit({ type: 'request-resolved', conversationId, requestId: event.requestId, confirmed: event.confirmed })
      case 'completed':
        return end({ ...turn, type: 'completed', answer: event.answer }, event.toolClosed)
      case 'stopped':
      case 'failed': {
        // 没有回字不代表请求没发出去。只有确认没发才省去扣费提醒。送没送到都说不准的，另有一句更重的。
        const mayHaveCharged = event.requestSent !== false
        const interrupted = {
          ...turn, hasProgress: event.hasProgress,
          ...(mayHaveCharged && !event.hasProgress && !event.sendUnconfirmed ? { mayHaveCharged: true as const } : {}),
          ...(event.sendUnconfirmed ? { sendUnconfirmed: true as const } : {}),
        }
        if (event.type === 'stopped') return end({ ...interrupted, type: 'stopped' }, event.toolClosed)
        return end({ ...interrupted, type: 'failed', failure: inGroup(event.error, mayHaveCharged && event.hasProgress) }, event.toolClosed)
      }
    }
  }

  async function readImages(lease: GroupChatLease, attachments: readonly ChatMessageAttachmentInput[]): Promise<HostedChatImage[]> {
    const images: HostedChatImage[] = []
    for (const { attachmentId, kind } of attachments) {
      if (kind !== 'image') throw new GroupChatError('INVALID_INPUT', '暂时只能附加图片')
      images.push(await readImage(lease, attachmentId))
    }
    assertImageBytes(images.map(({ bytes }) => bytes.byteLength))
    return images
  }

  async function prepareSend(input: Parameters<GroupChatPort['send']>[0]): Promise<HostedChatResult<HostedChatImage[]>> {
    const opened = await ensureReady(input)
    return opened.ok ? { ok: true, data: await readImages(input.lease, input.attachments) } : opened
  }

  const unsubscribe = port.subscribe(forward)

  return {
    async listMembers({ lease }) {
      const { providers } = unwrap(await port.listProviders({ lease }), 'MEMBER_UNAVAILABLE')
      return providers.filter(({ id }) => isProviderId(id)).map(({ id, displayName, availability, unavailableReason, billingSource }) => ({
        providerId: id,
        displayName,
        available: availability === 'ready',
        unavailableReason: availability === 'ready' ? null : unavailableReason === deepSeekOffMessage ? '已暂时停用' : unavailableLabels[availability],
        billingSource: billingSource.activeSource ?? 'xingmang-account',
      }))
    },

    async openConversation({ lease, providerId, folderPath, title }) {
      if (!isProviderId(providerId)) throw new GroupChatError('MEMBER_UNAVAILABLE')
      const { conversationId } = unwrap(await port.open({
        lease, providerId, projectPath: folderPath, title, permission: 'ask-every-write',
      }), 'MEMBER_UNAVAILABLE')
      ready.add(conversationId)
      return { conversationId }
    },

    async send(input): Promise<GroupChatSendOutcome> {
      const { lease, conversationId, clientRequestId, text } = input
      const controller = new AbortController()
      const abandoned = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new GroupChatError('CANCELLED')))
      })
      preparing.set(controller, conversationId)
      // 到 port.send 以前什么都没交出去，出错都算确定没发。
      let images: HostedChatImage[]
      try {
        // 作罢的不等它读完：读得再慢，点了停止也马上停。
        const prepared = await Promise.race([prepareSend(input), abandoned])
        // 刚读完就被叫停的，也算停了。
        if (controller.signal.aborted) throw new GroupChatError('CANCELLED')
        if (!prepared.ok) return { status: 'rejected', failure: inGroup(prepared.error) }
        images = prepared.data
      } catch (error) {
        const { code, message } = error instanceof GroupChatError ? error : new GroupChatError('INVALID_INPUT', '附件无法读取，请重新添加')
        return { status: 'rejected', failure: { code, customerMessage: message, retryable: false } }
      } finally {
        preparing.delete(controller)
      }
      const result = await port.send({
        lease, conversationId, clientRequestId, text, permission: 'ask-every-write', ...(images.length > 0 ? { images } : {}),
      })
      if (result.outcome === 'accepted') return { status: 'accepted', turnId: result.turnId }
      return result.outcome === 'not-sent' ? { status: 'rejected', failure: inGroup(result.error) } : { status: 'unknown' }
    },

    async stop(input) {
      const unsent = abandon(input.conversationId)
      const halted = await halt('stop', input)
      return unsent ? { ...halted, unsent } : halted
    },
    async close(input) {
      abandon(input.conversationId)
      return halt('close', input)
    },

    async respond({ lease, conversationId, response, reason }) {
      // 界面的回答原样带过来，内容由对话服务核对。
      const reply = response as ChatInteractiveResponseInput
      const { requestId } = response
      if (reply.kind === 'question') {
        const { answers, freeTextAnswers, unanswered } = reply
        unwrap(await port.respondQuestion({
          lease, conversationId, requestId, answers,
          ...(freeTextAnswers === undefined ? {} : { freeTextAnswers }), ...(unanswered === undefined ? {} : { unanswered }),
        }), 'REQUEST_EXPIRED')
        return
      }
      if (reply.kind !== 'permission') throw new GroupChatError('REQUEST_EXPIRED')
      const decision = reply.decision === 'allow-once' ? 'allow-once' : 'deny'
      unwrap(await port.respondApproval({
        lease, conversationId, requestId, decision, ...(decision === 'deny' && reason ? { reason } : {}),
      }), 'REQUEST_EXPIRED')
    },

    async readAnswer(input) {
      if (!(await ensureReady(input)).ok) return null
      const result = await port.readLatestAnswer({ lease: input.lease, conversationId: input.conversationId })
      return result.ok && result.data.status === 'found' ? result.data.text : null
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    dispose() {
      abandon()
      unsubscribe()
      listeners.clear()
    },
  }
}
