import { inspectAiImage } from '../../ai-asset-store'
import { CHAT_ATTACHMENT_LIMITS } from '../../ai-chat-attachments'
import { createNativeChatService, type NativeChatService, type NativeChatServiceOptions } from '../service'
import type { ChatDomainEvent, ChatErrorCode } from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { failure } from '../service-scope'
import type { NativeChatTurnExtras } from '../service-turns'
import type {
  HostedChatError, HostedChatEvent, HostedChatFileChange, HostedChatImage, HostedChatOrigin, HostedChatPermission,
  HostedChatPort, HostedChatResult, HostedChats, HostedChatSendInput, HostedChatSendResult, HostedChatWriteTarget,
} from './types'

const maxImages = 8
const maxReason = 2000

export interface HostedChatDependencies {
  currentLease(): UiAccountLease | null
  /** The service behind the home page. Whoever created it also disposes of it. */
  home: NativeChatService
  /** The same service on an index of its own, for conversations that the home page must not list. */
  hidden: NativeChatService
}

/** Call once, with the same options as the service of the home page. */
export function createHostedChats(options: NativeChatServiceOptions, home: NativeChatService): HostedChats {
  return connectHostedChats({
    currentLease: options.currentLease, home, hidden: createNativeChatService({ ...options, hidden: true }),
  })
}

function refusal(code: ChatErrorCode): { readonly ok: false; readonly error: HostedChatError } {
  return { ok: false, error: failure(code) }
}

function sameLease(a: UiAccountLease | null | undefined, b: UiAccountLease): boolean {
  return a?.siteId === b.siteId && a.userId === b.userId && a.sessionRevision === b.sessionRevision
}

/** Codex is the only one whose `ask` writes without asking, so only Codex needs the closed sandbox. */
function turnPermission(permission: HostedChatPermission) {
  return permission === 'ask-every-write'
    ? { permissionMode: 'ask' as const, askBeforeEveryWrite: true }
    : { permissionMode: permission, askBeforeEveryWrite: false }
}

function checkImages(images: readonly HostedChatImage[] = []): NativeChatTurnExtras['images'] | null {
  if (images.length > maxImages) return null
  const checked = []
  for (const { bytes } of images) {
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > CHAT_ATTACHMENT_LIMITS.storedBytes) return null
    try {
      const copy = Buffer.from(bytes)
      checked.push({ mimeType: inspectAiImage(copy).mimeType, bytes: copy })
    } catch {
      return null
    }
  }
  return checked
}

type Settled = { readonly toolClosed: boolean; readonly progress: boolean }

/** Turns the events of one turn into those of a port, and holds the last one until the tool is gone. */
function createTurnReporter(
  origin: HostedChatOrigin, { lease, conversationId, clientRequestId }: HostedChatSendInput, emit: (event: HostedChatEvent) => void,
) {
  const targets = new Map<string, Pick<Extract<HostedChatEvent, { type: 'approval-opened' }>, 'writeTargets' | 'fileChanges'>>()
  let openRequest: string | undefined
  let turnId: string | undefined
  let last: ((toolClosed: boolean) => HostedChatEvent) | undefined

  function onEvent(event: ChatDomainEvent, receipt?: 'confirmed'): void {
    if (event.type === 'turn-started') turnId = event.turnId
    if (!turnId) return
    const scope = { origin, sessionRevision: lease.sessionRevision, conversationId, clientRequestId, turnId }
    switch (event.type) {
      case 'turn-started': return emit({ ...scope, type: 'turn-started' })
      case 'message-delta': return emit({ ...scope, type: 'text', messageId: event.messageId, delta: event.delta })
      case 'reasoning-delta': return emit({ ...scope, type: 'reasoning', messageId: event.messageId, delta: event.delta })
      case 'tool-activity': return emit({
        ...scope, type: 'step', message: event.message,
        ...(event.message.activity?.awaitingApproval && openRequest ? { requestId: openRequest } : {}),
      })
      case 'interactive-request-opened': {
        const { request } = event
        openRequest = request.requestId
        if (request.kind === 'question') return emit({ ...scope, type: 'question-opened', request })
        // The service opens no other kind: a plan arrives as a question.
        if (request.kind !== 'permission') return
        // The files may have changed while this request waited behind another one.
        const { writeTargets = null, fileChanges = null } = targets.get(request.requestId) ?? {}
        return emit({
          ...scope, type: 'approval-opened', request, writeTargets: request.approval.complete ? writeTargets : null, fileChanges,
        })
      }
      case 'interactive-request-resolved':
        if (openRequest === event.requestId) openRequest = undefined
        return emit({ ...scope, type: 'request-closed', requestId: event.requestId, confirmed: receipt === 'confirmed' })
      case 'turn-completed':
        last = toolClosed => ({
          ...scope, type: 'completed', toolClosed, answer: event.message.content, contextUsage: event.contextUsage,
        })
        return
      case 'turn-stopped':
      case 'turn-failed': {
        const interrupted = {
          ...scope, hasProgress: event.hasProgress, requestSent: event.requestSent,
          ...(event.sendUnconfirmed ? { sendUnconfirmed: true as const } : {}),
        }
        last = toolClosed => event.type === 'turn-stopped'
          ? { ...interrupted, type: 'stopped', toolClosed, reason: event.reason ?? null }
          : { ...interrupted, type: 'failed', toolClosed, error: event.error, reason: event.stopReason ?? null }
      }
    }
  }

  return {
    onEvent,
    onWriteTargets(
      requestId: string, writeTargets: readonly HostedChatWriteTarget[] | null, fileChanges: readonly HostedChatFileChange[] | null,
    ) { targets.set(requestId, { writeTargets, fileChanges }) },
    onSettled({ toolClosed, progress }: Settled) {
      if (last) return emit(last(toolClosed))
      if (turnId) emit({
        origin, sessionRevision: lease.sessionRevision, conversationId, clientRequestId, turnId,
        type: 'stopped', toolClosed, reason: null, hasProgress: progress,
      })
    },
  }
}

export function connectHostedChats({ currentLease, home, hidden }: HostedChatDependencies): HostedChats {
  const listeners = new Map<HostedChatOrigin, Set<(event: HostedChatEvent) => void>>()
  const ports = new Map<HostedChatOrigin, HostedChatPort>()
  let switches = 0

  function emit(event: HostedChatEvent): void {
    for (const listener of [...listeners.get(event.origin) ?? []]) {
      try { listener(structuredClone(event)) } catch { /* One feature cannot stop a turn or another listener. */ }
    }
  }

  // The sign-in may already have changed although nobody has been told. The
  // services compare again as they start, in the same tick as this check.
  function refuse(lease: UiAccountLease): ReturnType<typeof refusal> | null {
    let current: UiAccountLease | null = null
    try { current = currentLease() } catch { /* Same as signed out. */ }
    if (!current) return refusal('UNAUTHENTICATED')
    return lease && sameLease(current, lease) ? null : refusal('ACCOUNT_SWITCHED')
  }

  function createPort(origin: HostedChatOrigin): HostedChatPort {
    const service = origin === 'teamwork' || origin === 'group' ? hidden : home

    async function owned<T>(
      { lease }: { readonly lease: UiAccountLease }, work: () => Promise<HostedChatResult<T>>,
    ): Promise<HostedChatResult<T>> {
      return refuse(lease) ?? work()
    }

    const port: HostedChatPort = {
      origin,
      listProviders: input => owned(input, () => service.listProviders()),
      getProviderOptions: ({ lease, ...input }) => owned({ lease }, () => service.getProviderOptions(input)),
      // Selections are only known to the service of the home page, whatever the origin.
      inspectFolder: ({ lease, folderId }) => owned({ lease }, async () => {
        const found = await home.hosted.inspectFolder(folderId)
        return found.ok ? { ok: true, data: { projectPath: found.data.projectPath, displayName: found.data.projectFolder.displayName } } : found
      }),
      grantFolder: ({ lease, projectPath }) => owned({ lease }, async () => {
        const granted = await home.hosted.grantFolder(projectPath)
        return granted.ok ? { ok: true, data: { folderId: granted.data.folderId, displayName: granted.data.displayName } } : granted
      }),
      async open({ lease, providerId, projectPath, permission, title, modelId, reasoningEffort }) {
        const folder = projectPath === null ? null : await owned({ lease }, () => service.hosted.grantFolder(projectPath))
        if (folder && !folder.ok) return folder
        const { permissionMode } = turnPermission(permission)
        const create = origin === 'automation' ? service.hosted.createAutomationConversation : service.createConversation
        const created = await owned({ lease }, () => create({
          providerId, permissionMode, title, modelId, reasoningEffort, ...(folder ? { projectFolderId: folder.data.folderId } : {}),
        }))
        return created.ok ? { ok: true, data: { conversationId: created.data.conversationId } } : created
      },
      async resume(input) {
        const found = await owned(input, () => service.hosted.restore(input.conversationId, input.projectPath))
        if (!found.ok) return found
        const { conversationId, activeTurnId, lastStopReason, lastStopHasProgress } = found.data
        // Its last result was never saved, so it may well have done something.
        const cut = activeTurnId && service.getActiveTurns().every(turn => turn.conversationId !== conversationId)
        return { ok: true, data: cut
          ? { conversationId, lastStopReason: 'app-restarted', lastStopHasProgress: true }
          : { conversationId, lastStopReason, lastStopHasProgress } }
      },
      async send(input): Promise<HostedChatSendResult> {
        const { conversationId, clientRequestId, text } = input
        const refused = refuse(input.lease)
        if (refused) return { outcome: 'not-sent', error: refused.error }
        const images = checkImages(input.images)
        if (!images) return { outcome: 'not-sent', error: failure('INVALID_INPUT', '这张图片无法使用，请换一张。') }
        const { permissionMode, askBeforeEveryWrite } = turnPermission(input.permission)
        const result = await service.hosted.submitTurn({ conversationId, clientRequestId, text, permissionMode }, origin, {
          askBeforeEveryWrite, keepPermission: true, ...(images.length ? { images } : {}),
          ...createTurnReporter(origin, input, emit),
        })
        return result.outcome === 'accepted' ? { outcome: 'accepted', turnId: result.turnId } : result
      },
      stop: input => owned(input, () => service.hosted.halt(input.conversationId, origin)),
      close: input => owned(input, async () => {
        const halted = await service.hosted.halt(input.conversationId, origin)
        if (halted.ok && halted.data.toolClosed) service.hosted.letGo(input.conversationId)
        return halted
      }),
      async getPendingRequest(input) {
        const running = service.getActiveTurns().find(turn => turn.conversationId === input.conversationId)
        if (running && running.origin !== origin) return refuse(input.lease) ?? { ok: true, data: null }
        const found = await owned(input, () => service.getConversation({ conversationId: input.conversationId, limit: 1 }))
        return found.ok ? { ok: true, data: found.data.pendingRequest ?? null } : found
      },
      async respondApproval({ lease, conversationId, requestId, decision, reason }) {
        if (reason !== undefined && (typeof reason !== 'string' || reason.length > maxReason)) return refusal('INVALID_INPUT')
        const result = await owned({ lease }, () => service.hosted.respond(
          { kind: 'permission', conversationId, requestId, sessionRevision: lease.sessionRevision, decision }, { origin, reason },
        ))
        return result.ok ? { ok: true, data: { requestId } } : result
      },
      async respondQuestion({ lease, conversationId, requestId, answers, freeTextAnswers, unanswered }) {
        const result = await owned({ lease }, () => service.hosted.respond({
          kind: 'question', conversationId, requestId, sessionRevision: lease.sessionRevision, answers,
          ...(freeTextAnswers ? { freeTextAnswers } : {}), ...(unanswered === undefined ? {} : { unanswered }),
        }, { origin }))
        return result.ok ? { ok: true, data: { requestId } } : result
      },
      async readLatestAnswer(input) {
        const answer = await owned(input, () => service.hosted.latestAnswer(input.conversationId))
        if (!answer.ok) return answer
        return { ok: true, data: typeof answer.data === 'string' ? { status: answer.data } : { status: 'found', ...answer.data } }
      },
      getActiveTurnCount: () => service.getActiveTurns().filter(turn => turn.origin === origin).length,
      subscribe(listener) {
        const own = listeners.get(origin) ?? new Set()
        listeners.set(origin, own.add(listener))
        return () => { own.delete(listener) }
      },
    }
    return Object.freeze(port)
  }

  return {
    port(origin) {
      const port = ports.get(origin) ?? createPort(origin)
      ports.set(origin, port)
      return port
    },
    getActiveTurnCount: () => home.getActiveTurnCount() + hidden.getActiveTurnCount(),
    holdNewTurns(until) {
      const release = [home, hidden].map(service => service.holdNewTurns(until))
      return () => { for (const letGo of release) letGo() }
    },
    quiesce: () => hidden.quiesce(),
    async accountSwitched(homeSwitched) {
      const id = ++switches
      await Promise.all([hidden.accountSwitched(), homeSwitched])
      if (id !== switches) return
      const lease = currentLease()
      for (const origin of listeners.keys()) emit({ type: 'account-reset', origin, lease })
    },
    toolsChanged: () => hidden.hosted.forgetTools(),
    async dispose() {
      await hidden.dispose()
      listeners.clear()
    },
  }
}
