import type {
  ChatCancelVoiceModelDownloadResult, ChatDomainEvent, ChatDomainService, ChatDownloadVoiceModelResult, ChatErrorCode,
  ChatOpenSystemMicrophoneSettingsResult, ChatStartVoiceInputResult, ChatStopVoiceInputResult, ChatVoiceInputSnapshot,
} from '../ui-bridge/core/chat-contract'
import { uiOk, type UiAccountLease, type UiPlatformId, type UiResult, type UiUnsubscribe } from '../ui-bridge/core/common'
import { describeModelFailure, describeRecognizerFailure, describeRecorderFailure, describeSettingsOpened, speechErrors, speechNotices, unavailable } from './copy'
import type { MicrophoneAccess } from './microphone-access'
import { SpeechModelError, type SpeechModelStore } from './model-store'
import { RecognizerError, type RecognizerProcess, type RecognizerStream } from './recognizer-process'
import type { RecorderFailure } from './recorder-protocol'
import type { RecorderEvents, RecorderHandle } from './recorder-window'

/**
 * 语音听写对外的那一层，补上对话契约里的六个方法。
 *
 * 字只通过事件和返回值给输入框，这里没有任何一条路会替客户发出去。换账号、窗口没了，
 * 这一次听写当场作废：关麦，识别到一半的丢掉，不给下一个账号。
 */

type VoiceMethods = Pick<ChatDomainService, 'getVoiceInputState' | 'downloadVoiceModel' | 'cancelVoiceModelDownload'
  | 'openSystemMicrophoneSettings' | 'startVoiceInput' | 'stopVoiceInput'>
type VoiceEvent = Extract<ChatDomainEvent, { type: 'voice-input-state-changed' | 'voice-input-transcript' }>
type VoiceResult<T> = UiResult<T, ChatErrorCode>

export interface SpeechService extends VoiceMethods {
  /** 这台电脑、这个版本能不能用。不能用时六个方法都回“还没开放”，入口不要显示。 */
  isOpen(): boolean
  subscribe(listener: (event: VoiceEvent) => void): UiUnsubscribe
  /** 换账号、退出登录时先叫它。返回时麦克风已经关了。语音包接着下，跟账号没关系。 */
  quiesce(): Promise<void>
  dispose(): Promise<void>
}

/** gone：主窗口关了、崩了、重新加载了；away：主窗口收起来了、锁屏了、电脑睡了。 */
export type SpeechOwnerChange = 'gone' | 'away'

export interface SpeechServiceParts<TPort> {
  readonly open: boolean
  readonly platform: UiPlatformId
  currentLease(): UiAccountLease | null
  readonly models: SpeechModelStore
  readonly recognizer: RecognizerProcess<TPort>
  readonly microphone: MicrophoneAccess
  /** 主窗口现在看得见。 */
  isOwnerVisible(): boolean
  createAudioChannel(): { readonly recorder: TPort, readonly recognizer: TPort }
  openRecorder(audio: TPort, events: RecorderEvents): RecorderHandle
  watchOwner(listener: (change: SpeechOwnerChange) => void): () => void
  readonly log: (level: 'info' | 'warn', event: string, message: string, detail?: string) => void
  readonly now?: () => number
}

export const maximumDictationMs = 5 * 60_000
export const silenceLimitMs = 30_000
const watchMs = 1_000

interface Dictation {
  readonly lease: UiAccountLease
  recorder: RecorderHandle | null
  stream: RecognizerStream | null
  unwatch: () => void
  timer?: ReturnType<typeof setInterval>
  listening: boolean
  /** 作废了：后到的结果一律不要。 */
  dropped: boolean
  /** 还没开成，主窗口就收起来了。 */
  hidden: boolean
  text: string
  heard: boolean
  startedAt: number
  /** 从什么时候起没人说话。模型还没加载好之前听不出来，不计时。 */
  quietSince: number | null
  finishing: Promise<FinishedDictation> | null
  /** 还没开成就要停时，叫醒正在等开麦的那一边。 */
  abandon(): void
}

interface FinishedDictation {
  readonly text: string
  readonly dropped: boolean
}

function sameSession(left: UiAccountLease, right: UiAccountLease | null): boolean {
  return right !== null && left.siteId === right.siteId && left.userId === right.userId && left.sessionRevision === right.sessionRevision
}

function sizeLabel(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)} MB`
}

export function createSpeechServiceFromParts<TPort>(parts: SpeechServiceParts<TPort>): SpeechService {
  const { models, microphone, recognizer } = parts
  const now = parts.now ?? (() => performance.now())
  const listeners = new Set<(event: VoiceEvent) => void>()
  let current: Dictation | null = null
  let download: { readonly abort: AbortController, percent: number, readonly done: Promise<void> } | null = null
  /** 上一次为什么停、为什么没下成。客户再动手时清掉。 */
  let notice: string | null = null
  let disposed = false

  function snapshot(): ChatVoiceInputSnapshot {
    const size = { modelSizeBytes: models.totalBytes, modelSizeLabel: sizeLabel(models.totalBytes) }
    if (current?.listening) {
      return { ...size, state: 'listening', partialTranscript: current.text, customerMessage: speechNotices.listening }
    }
    if (download) {
      return { ...size, state: 'downloading', downloadProgressPercent: download.percent, customerMessage: speechNotices.downloading }
    }
    if (!models.isReady()) return { ...size, state: 'not-downloaded', customerMessage: notice ?? speechNotices.needsDownload }
    if (microphone.permission() === 'denied') {
      return { ...size, state: 'no-microphone-permission', customerMessage: speechNotices.noPermission }
    }
    return { ...size, state: 'ready', customerMessage: notice ?? speechNotices.ready }
  }

  function emit(event: VoiceEvent): void {
    for (const listener of [...listeners]) {
      try { listener(event) } catch { /* 一个听的人出错，不能把麦克风留在开着的状态。 */ }
    }
  }

  function emitState(): void {
    const lease = disposed ? null : parts.currentLease()
    if (lease) emit({ type: 'voice-input-state-changed', sessionRevision: lease.sessionRevision, snapshot: snapshot() })
  }

  /** 当场作废：关麦、丢掉没识别完的，不给任何字。 */
  function drop(dictation: Dictation): void {
    if (dictation.dropped) return
    dictation.dropped = true
    dictation.text = ''
    clearInterval(dictation.timer)
    dictation.unwatch()
    dictation.recorder?.destroy()
    dictation.stream?.cancel()
    if (current === dictation) current = null
    dictation.abandon()
  }

  /** 正常停下：先关麦，再等最后几个字，然后把整段字给输入框。 */
  function finish(dictation: Dictation, reason: string | null, failure: RecognizerError | null = null): Promise<FinishedDictation> {
    dictation.finishing ??= settle(dictation, reason, failure)
    return dictation.finishing
  }

  async function settle(dictation: Dictation, reason: string | null, failure: RecognizerError | null): Promise<FinishedDictation> {
    clearInterval(dictation.timer)
    let problem = failure
    if (problem) dictation.recorder?.destroy()
    else {
      await dictation.recorder?.stop()
      try {
        if (!dictation.dropped && dictation.stream) dictation.text = await dictation.stream.finish()
      } catch (error) {
        problem = error instanceof RecognizerError ? error : new RecognizerError('failed')
      }
    }
    if (!dictation.dropped && !sameSession(dictation.lease, parts.currentLease())) drop(dictation)
    if (dictation.dropped) return { text: '', dropped: true }
    if (problem?.reason === 'model-damaged') await models.remove().catch((error: unknown) => {
      parts.log('warn', 'speech.model.remove-failed', '坏掉的语音包没删掉', String(error))
    })
    if (dictation.dropped) return { text: '', dropped: true }
    dictation.unwatch()
    current = null
    notice = problem ? describeRecognizerFailure(problem.reason, dictation.text !== '')
      : reason ?? (dictation.text === '' && !dictation.heard ? speechNotices.neverHeard : null)
    parts.log(problem ? 'warn' : 'info', 'speech.dictation.finished', '听写结束', problem ? `${problem.reason} ${problem.message}` : undefined)
    const { sessionRevision } = dictation.lease
    emit({ type: 'voice-input-transcript', sessionRevision, text: dictation.text, final: true })
    emitState()
    return { text: dictation.text, dropped: false }
  }

  function watch(dictation: Dictation): void {
    if (!sameSession(dictation.lease, parts.currentLease())) {
      drop(dictation)
      emitState()
      return
    }
    const time = now()
    if (time - dictation.startedAt >= maximumDictationMs) void finish(dictation, speechNotices.tooLong)
    else if (dictation.quietSince !== null && time - dictation.quietSince >= silenceLimitMs) {
      void finish(dictation, dictation.heard ? speechNotices.silent : speechNotices.neverHeard)
    }
  }

  function onOwnerChange(dictation: Dictation, change: SpeechOwnerChange): void {
    if (dictation.dropped) return
    if (change === 'away') {
      if (dictation.listening) {
        void finish(dictation, speechNotices.hidden)
        return
      }
      dictation.hidden = true
      notice = speechNotices.hidden
    }
    drop(dictation)
    emitState()
  }

  /** 当面看一眼主窗口还看得见，不只等它的通知：点听写那一刻它可能就已经收着。 */
  function inView(dictation: Dictation): boolean {
    if (!dictation.dropped && !parts.isOwnerVisible()) onOwnerChange(dictation, 'away')
    return !dictation.dropped
  }

  /** 还没开成就停了：换了账号，窗口收起来了，或者客户自己不要了。 */
  function interrupted(dictation: Dictation): VoiceResult<never> {
    if (!sameSession(dictation.lease, parts.currentLease())) return speechErrors.accountSwitched
    return dictation.hidden ? unavailable(speechNotices.hidden) : speechErrors.notListening
  }

  /** 开录音窗口，等到真的在录。返回空就是开成了。 */
  function openMicrophone(dictation: Dictation): Promise<VoiceResult<never> | null> {
    return new Promise((resolve) => {
      function refuse(result: VoiceResult<never>): void {
        // 先给出原因，再收：收的时候会叫醒等着的那一边，那边只知道“停了”。
        resolve(result)
        drop(dictation)
      }
      dictation.abandon = () => resolve(interrupted(dictation))
      const channel = parts.createAudioChannel()
      try {
        dictation.stream = recognizer.open(channel.recognizer, {
          onReady() { dictation.quietSince ??= now() },
          onSpeech() {
            dictation.heard = true
            dictation.quietSince = now()
          },
          onText(text) {
            if (dictation.dropped || dictation.finishing || text === dictation.text) return
            dictation.text = text
            if (dictation.listening) emit({ type: 'voice-input-transcript', sessionRevision: dictation.lease.sessionRevision, text, final: false })
          },
          onFailure(error) {
            if (dictation.dropped) return
            if (dictation.listening) void finish(dictation, null, error)
            else void refuseBrokenRecognizer(error)
          },
        })
        dictation.recorder = parts.openRecorder(channel.recorder, {
          onStarted() { if (!dictation.dropped) resolve(null) },
          onFailure(reason: RecorderFailure, detail) {
            if (dictation.dropped) return
            parts.log('warn', 'speech.microphone.failed', '麦克风没打开', `${reason} ${detail}`)
            refuse(reason === 'permission' ? speechErrors.noPermission : unavailable(describeRecorderFailure(reason)))
          },
          onLost(detail) {
            parts.log('warn', 'speech.microphone.lost', '麦克风断开了', detail)
            if (!dictation.dropped) void finish(dictation, speechNotices.unplugged)
          },
        })
      } catch (error) {
        parts.log('warn', 'speech.start.failed', '听写没有启动', String(error))
        refuse(unavailable(describeRecorderFailure('unavailable')))
      }

      async function refuseBrokenRecognizer(error: RecognizerError): Promise<void> {
        if (error.reason === 'model-damaged') await models.remove().catch(() => undefined)
        notice = error.reason === 'model-damaged' ? speechNotices.modelDamaged : null
        refuse(error.reason === 'model-damaged'
          ? speechErrors.modelDamaged
          : unavailable(describeRecognizerFailure(error.reason, false)))
      }
    })
  }

  async function runDownload(abort: AbortController): Promise<void> {
    try {
      await models.download(abort.signal, (transferred) => {
        // 最后一点要核对完才算，核对完之前停在 99。
        const percent = Math.min(99, Math.floor(transferred / models.totalBytes * 100))
        if (!download || percent === download.percent) return
        download.percent = percent
        emitState()
      })
      notice = null
      parts.log('info', 'speech.model.downloaded', '语音包已下载')
    } catch (error) {
      const failure = error instanceof SpeechModelError ? error : new SpeechModelError('storage', String(error), error)
      notice = describeModelFailure(failure.reason)
      parts.log(failure.reason === 'cancelled' ? 'info' : 'warn', 'speech.model.stopped', '语音包没下完', `${failure.reason} ${failure.message}`)
    } finally {
      download = null
      emitState()
    }
  }

  /** 每个方法开头都一样的两道：开放了没有、登录了没有。 */
  function admit(): { readonly lease: UiAccountLease } | { readonly refused: VoiceResult<never> } {
    if (!parts.open || disposed) return { refused: speechErrors.notOpen }
    const lease = parts.currentLease()
    return lease ? { lease } : { refused: speechErrors.signedOut }
  }

  return {
    isOpen: () => parts.open && !disposed,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    async getVoiceInputState(): Promise<VoiceResult<ChatVoiceInputSnapshot>> {
      const admitted = admit()
      return 'refused' in admitted ? admitted.refused : uiOk(snapshot())
    },

    async downloadVoiceModel(): Promise<VoiceResult<ChatDownloadVoiceModelResult>> {
      const admitted = admit()
      if ('refused' in admitted) return admitted.refused
      if (download) return speechErrors.downloading
      if (models.isReady()) return uiOk({ snapshot: snapshot() })
      const abort = new AbortController()
      let finished = (): void => undefined
      // 先占住位置：量磁盘的那一会儿里再点一次，不会下两份。
      download = { abort, percent: 0, done: new Promise<void>((resolve) => { finished = resolve }) }
      const shortage = await models.describeShortage()
      if (shortage) {
        download = null
        notice = shortage
        finished()
        return unavailable(shortage)
      }
      notice = null
      void runDownload(abort).finally(finished)
      const result = snapshot()
      emitState()
      return uiOk({ snapshot: result })
    },

    async cancelVoiceModelDownload(): Promise<VoiceResult<ChatCancelVoiceModelDownloadResult>> {
      const admitted = admit()
      if ('refused' in admitted) return admitted.refused
      const running = download
      if (!running) return uiOk({ cancelled: false, snapshot: snapshot() })
      running.abort.abort(new Error('客户取消'))
      await running.done
      // 取消的那一下刚好下完了：不说成取消了。
      return uiOk({ cancelled: !models.isReady(), snapshot: snapshot() })
    },

    async openSystemMicrophoneSettings(): Promise<VoiceResult<ChatOpenSystemMicrophoneSettingsResult>> {
      const admitted = admit()
      if ('refused' in admitted) return admitted.refused
      const opened = await microphone.openSettings()
      if (!opened && parts.platform !== 'linux') return speechErrors.settingsNotOpened
      return uiOk({ opened, platform: parts.platform, customerMessage: describeSettingsOpened(parts.platform) })
    },

    async startVoiceInput(input): Promise<VoiceResult<ChatStartVoiceInputResult>> {
      if (input !== undefined && (typeof input !== 'object' || input === null)) return speechErrors.invalidInput
      const admitted = admit()
      if ('refused' in admitted) return admitted.refused
      if (current) return speechErrors.alreadyListening
      if (download) return speechErrors.downloading
      if (!models.isReady()) return speechErrors.notDownloaded
      const { lease } = admitted
      const dictation: Dictation = {
        lease, recorder: null, stream: null, unwatch: () => undefined, abandon: () => undefined,
        listening: false, dropped: false, hidden: false, text: '', heard: false, startedAt: now(), quietSince: null, finishing: null,
      }
      // 先占住位置：等系统问客户的那一会儿里再点一次，不会开出第二个。
      current = dictation
      notice = null
      // 问授权之前就看着窗口：客户可能放着系统那个框不点，先把星芒收起来。
      dictation.unwatch = parts.watchOwner((change) => onOwnerChange(dictation, change))
      if (dictation.dropped) dictation.unwatch()
      const permission = microphone.permission()
      let allowed = permission === 'allowed'
      if (permission === 'ask' && inView(dictation)) allowed = await microphone.ask().catch(() => false)
      if (!inView(dictation) || !sameSession(lease, parts.currentLease())) {
        drop(dictation)
        return interrupted(dictation)
      }
      if (!allowed) {
        drop(dictation)
        emitState()
        return speechErrors.noPermission
      }
      const refused = await openMicrophone(dictation)
      if (!refused && !dictation.dropped && !sameSession(lease, parts.currentLease())) drop(dictation)
      if (refused || dictation.dropped) {
        emitState()
        return refused ?? interrupted(dictation)
      }
      dictation.listening = true
      dictation.startedAt = now()
      if (dictation.quietSince !== null) dictation.quietSince = dictation.startedAt
      dictation.timer = setInterval(() => watch(dictation), watchMs)
      parts.log('info', 'speech.dictation.started', '开始听写')
      const result = snapshot()
      emitState()
      if (dictation.text) emit({ type: 'voice-input-transcript', sessionRevision: lease.sessionRevision, text: dictation.text, final: false })
      return uiOk({ snapshot: result })
    },

    async stopVoiceInput(input): Promise<VoiceResult<ChatStopVoiceInputResult>> {
      if (input !== undefined && (typeof input !== 'object' || input === null)) return speechErrors.invalidInput
      const admitted = admit()
      if ('refused' in admitted) return admitted.refused
      const dictation = current
      if (!dictation) return speechErrors.notListening
      if (input?.cancel === true || !dictation.listening) {
        drop(dictation)
        emitState()
        return uiOk({ snapshot: snapshot(), transcript: '', cancelled: true })
      }
      const finished = await finish(dictation, null)
      if (!sameSession(dictation.lease, parts.currentLease())) return speechErrors.accountSwitched
      return uiOk({ snapshot: snapshot(), transcript: finished.text, cancelled: finished.dropped })
    },

    async quiesce() {
      if (!current) return
      drop(current)
      emitState()
    },

    async dispose() {
      if (disposed) return
      disposed = true
      if (current) drop(current)
      listeners.clear()
      recognizer.dispose()
      const running = download
      running?.abort.abort(new Error('软件要退出'))
      await running?.done
    },
  }
}
