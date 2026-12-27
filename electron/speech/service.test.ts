import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UiAccountLease, UiPlatformId } from '../ui-bridge/core/common'
import type { MicrophonePermission } from './microphone-access'
import { SpeechModelError, type SpeechModelFailure } from './model-store'
import { RecognizerError, type RecognizerFailure, type RecognizerStreamEvents } from './recognizer-process'
import type { RecorderFailure } from './recorder-protocol'
import type { RecorderEvents } from './recorder-window'
import { createSpeechServiceFromParts, maximumDictationMs, silenceLimitMs, type SpeechOwnerChange, type SpeechService } from './service'

type VoiceEvent = Parameters<Parameters<SpeechService['subscribe']>[0]>[0]

const totalBytes = 242 * 1024 ** 2

interface SetupOptions {
  readonly open?: boolean
  readonly downloaded?: boolean
  readonly permission?: MicrophonePermission
  readonly platform?: UiPlatformId
  /** 缺省是一开就成。 */
  readonly microphone?: 'opens' | 'waits' | RecorderFailure
}

function setup(options: SetupOptions = {}) {
  const state = {
    lease: { siteId: 'xm', userId: 7, sessionRevision: 3 } as UiAccountLease | null,
    ready: options.downloaded ?? true,
    permission: options.permission ?? 'allowed' as MicrophonePermission,
    shortage: null as string | null,
    askAnswer: Promise.resolve(true),
    settingsOpen: true,
    visible: true,
  }
  const events: VoiceEvent[] = []
  const recorders: Array<{ events: RecorderEvents, stop: ReturnType<typeof vi.fn>, destroy: ReturnType<typeof vi.fn> }> = []
  const streams: Array<{ events: RecognizerStreamEvents, cancel: ReturnType<typeof vi.fn>, answer(text: string): void, fail(reason: RecognizerFailure): void }> = []
  const downloads: Array<{ progress(transferred: number): void, done(): void, fail(reason: SpeechModelFailure): void }> = []
  const watchers = new Set<(change: SpeechOwnerChange) => void>()
  const removed = vi.fn(async () => { state.ready = false })
  const disposeRecognizer = vi.fn()

  const service = createSpeechServiceFromParts<string>({
    open: options.open ?? true,
    platform: options.platform ?? 'windows',
    currentLease: () => state.lease,
    now: () => Date.now(),
    models: {
      totalBytes,
      isReady: () => state.ready,
      describeShortage: async () => state.shortage,
      remove: removed,
      download: (signal, onProgress) => new Promise<void>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new SpeechModelError('cancelled', 'cancelled')))
        downloads.push({
          progress: onProgress,
          done() { state.ready = true; resolve() },
          fail: (reason) => reject(new SpeechModelError(reason, 'HTTP 500 https://example.invalid')),
        })
      }),
    },
    recognizer: {
      dispose: disposeRecognizer,
      open(_audio, streamEvents) {
        let settle: { resolve(text: string): void, reject(error: unknown): void } | null = null
        const cancel = vi.fn(() => settle?.reject(new RecognizerError('failed')))
        streams.push({
          events: streamEvents,
          cancel,
          answer: (text) => settle?.resolve(text),
          fail(reason) {
            if (settle) settle.reject(new RecognizerError(reason, 'native 0xC0000005'))
            else streamEvents.onFailure(new RecognizerError(reason, 'native 0xC0000005'))
          },
        })
        return { cancel, finish: () => new Promise<string>((resolve, reject) => { settle = { resolve, reject } }) }
      },
    },
    microphone: {
      permission: () => state.permission,
      ask: () => state.askAnswer,
      openSettings: async () => state.settingsOpen,
    },
    isOwnerVisible: () => state.visible,
    createAudioChannel: () => ({ recorder: 'recorder', recognizer: 'recognizer' }),
    openRecorder(_audio, recorderEvents) {
      const recorder = { events: recorderEvents, stop: vi.fn(async () => undefined), destroy: vi.fn() }
      recorders.push(recorder)
      const microphone = options.microphone ?? 'opens'
      if (microphone === 'opens') queueMicrotask(() => recorderEvents.onStarted())
      else if (microphone !== 'waits') queueMicrotask(() => recorderEvents.onFailure(microphone, 'NotReadableError'))
      return recorder
    },
    watchOwner(listener) {
      watchers.add(listener)
      return () => { watchers.delete(listener) }
    },
    log: vi.fn(),
  })
  service.subscribe((event) => events.push(event))

  async function listen() {
    const started = await service.startVoiceInput()
    expect(started).toMatchObject({ ok: true, data: { snapshot: { state: 'listening' } } })
    const stream = streams.at(-1)!
    stream.events.onReady()
    return { stream, recorder: recorders.at(-1)! }
  }
  function say(text: string): void {
    const stream = streams.at(-1)!
    stream.events.onSpeech()
    stream.events.onText(text)
  }
  function owner(change: SpeechOwnerChange): void {
    for (const watcher of [...watchers]) watcher(change)
  }
  async function currentState() {
    const result = await service.getVoiceInputState()
    if (!result.ok) throw new Error(result.error.code)
    return result.data
  }
  const transcripts = () => events.flatMap((event) => event.type === 'voice-input-transcript' ? [[event.text, event.final]] : [])
  return { service, state, events, recorders, streams, downloads, watchers, removed, disposeRecognizer, listen, say, owner, currentState, transcripts }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('speech service', () => {
  it('puts the words into events while listening and returns the final text on stop', async () => {
    const f = setup()
    expect(await f.currentState()).toMatchObject({ state: 'ready', modelSizeBytes: totalBytes, modelSizeLabel: '242 MB' })
    const { stream, recorder } = await f.listen()
    f.say('帮我看')
    f.say('帮我看')
    f.say('帮我看看')
    expect(await f.currentState()).toMatchObject({ state: 'listening', partialTranscript: '帮我看看' })
    const stopping = f.service.stopVoiceInput()
    await settle()
    expect(recorder.stop).toHaveBeenCalledTimes(1)
    f.say('迟到的半句')
    stream.answer('帮我看看今天的单子。')
    await expect(stopping).resolves.toMatchObject({ ok: true, data: { transcript: '帮我看看今天的单子。', cancelled: false, snapshot: { state: 'ready' } } })
    expect(f.transcripts()).toEqual([['帮我看', false], ['帮我看看', false], ['帮我看看今天的单子。', true]])
    expect(f.events.every((event) => event.sessionRevision === 3)).toBe(true)
    expect(f.events.at(-1)).toMatchObject({ type: 'voice-input-state-changed', snapshot: { state: 'ready' } })
    expect(f.watchers.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives no text when the customer cancels', async () => {
    const f = setup()
    const { stream, recorder } = await f.listen()
    f.say('不要了')
    await expect(f.service.stopVoiceInput({ cancel: true })).resolves.toMatchObject({ ok: true, data: { transcript: '', cancelled: true, snapshot: { state: 'ready' } } })
    expect([stream.cancel.mock.calls.length, recorder.destroy.mock.calls.length]).toEqual([1, 1])
    expect(f.transcripts().some(([, final]) => final)).toBe(false)
  })

  it('can still be cancelled while the last words are being recognized', async () => {
    const f = setup()
    await f.listen()
    f.say('写到一半')
    const stopping = f.service.stopVoiceInput()
    await settle()
    await f.service.stopVoiceInput({ cancel: true })
    await expect(stopping).resolves.toMatchObject({ ok: true, data: { transcript: '', cancelled: true } })
    expect(f.transcripts().some(([, final]) => final)).toBe(false)
  })

  it('never offers a way to send: it only has the six voice methods and its own lifecycle', () => {
    expect(Object.keys(setup().service).sort()).toEqual(['cancelVoiceModelDownload', 'dispose', 'downloadVoiceModel', 'getVoiceInputState',
      'isOpen', 'openSystemMicrophoneSettings', 'quiesce', 'startVoiceInput', 'stopVoiceInput', 'subscribe'])
  })

  it.each([
    ['is refused by the system', { permission: 'denied' }, 'MICROPHONE_PERMISSION_DENIED', /系统设置/],
    ['is refused when it opens', { microphone: 'permission' }, 'MICROPHONE_PERMISSION_DENIED', /系统设置/],
    ['is missing', { microphone: 'no-device' }, 'VOICE_INPUT_UNAVAILABLE', /没找到麦克风/],
    ['is used by another program', { microphone: 'busy' }, 'VOICE_INPUT_UNAVAILABLE', /别的软件/],
    ['does not open', { microphone: 'unavailable' }, 'VOICE_INPUT_UNAVAILABLE', /没打开/],
  ] satisfies ReadonlyArray<readonly [string, SetupOptions, string, RegExp]>)('explains a microphone that %s and can try again', async (_name, options, code, message) => {
    const f = setup(options)
    const result = await f.service.startVoiceInput()
    expect(result).toMatchObject({ ok: false, error: { code, customerMessage: expect.stringMatching(message) } })
    expect(JSON.stringify(result)).not.toContain('NotReadable')
    expect(f.recorders.every((recorder) => recorder.destroy.mock.calls.length === 1)).toBe(true)
    expect(f.streams.every((stream) => stream.cancel.mock.calls.length === 1)).toBe(true)
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shows the missing permission as its own state', async () => {
    const f = setup({ permission: 'denied' })
    expect((await f.currentState()).state).toBe('no-microphone-permission')
    f.state.permission = 'allowed'
    expect((await f.currentState()).state).toBe('ready')
  })

  it('asks the system first where that is needed, and opens the microphone only after a yes', async () => {
    const f = setup({ permission: 'ask', platform: 'macos' })
    let answer: (allowed: boolean) => void = () => undefined
    f.state.askAnswer = new Promise((resolve) => { answer = resolve })
    const starting = f.service.startVoiceInput()
    await settle()
    expect(f.recorders).toHaveLength(0)
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_ALREADY_LISTENING' } })
    answer(false)
    await expect(starting).resolves.toMatchObject({ ok: false, error: { code: 'MICROPHONE_PERMISSION_DENIED' } })
    expect(f.recorders).toHaveLength(0)
    f.state.askAnswer = Promise.resolve(true)
    await f.listen()
  })

  it('refuses to listen before the voice package is there', async () => {
    const f = setup({ downloaded: false })
    expect(await f.currentState()).toMatchObject({ state: 'not-downloaded', customerMessage: expect.stringContaining('下载') })
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_MODEL_NOT_DOWNLOADED' } })
    expect(f.recorders).toHaveLength(0)
    await f.service.downloadVoiceModel()
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_MODEL_DOWNLOADING' } })
  })

  it('answers a download at once and reports every new percent', async () => {
    const f = setup({ downloaded: false })
    await expect(f.service.downloadVoiceModel()).resolves.toMatchObject({ ok: true, data: { snapshot: { state: 'downloading', downloadProgressPercent: 0 } } })
    await expect(f.service.downloadVoiceModel()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_MODEL_DOWNLOADING' } })
    for (const part of [0.1, 0.101, 0.5, 1]) f.downloads[0].progress(totalBytes * part)
    f.downloads[0].done()
    await settle()
    expect(f.events.flatMap((event) => event.type === 'voice-input-state-changed' ? [event.snapshot.downloadProgressPercent ?? event.snapshot.state] : []))
      .toEqual([0, 10, 50, 99, 'ready'])
    expect(f.downloads).toHaveLength(1)
  })

  it.each([
    ['network', /下次接着下/], ['denied', /余额/], ['missing', /稍后/], ['disk', /磁盘满了/], ['damaged', /重新下载/], ['storage', /存不进/],
  ] satisfies ReadonlyArray<readonly [SpeechModelFailure, RegExp]>)('explains a download that stopped: %s', async (reason, message) => {
    const f = setup({ downloaded: false })
    await f.service.downloadVoiceModel()
    f.downloads[0].fail(reason)
    await settle()
    const state = await f.currentState()
    expect(state).toMatchObject({ state: 'not-downloaded', customerMessage: expect.stringMatching(message) })
    expect(state.customerMessage).not.toMatch(/HTTP|https/)
    await expect(f.service.downloadVoiceModel()).resolves.toMatchObject({ ok: true })
  })

  it('says how much space is missing before it downloads anything', async () => {
    const f = setup({ downloaded: false })
    f.state.shortage = 'C 盘空间不足，只剩 90 MB，至少需要 342 MB，请先清理 C 盘再试'
    await expect(f.service.downloadVoiceModel()).resolves.toMatchObject({ ok: false, error: { customerMessage: f.state.shortage } })
    expect(f.downloads).toHaveLength(0)
    f.state.shortage = null
    await expect(f.service.downloadVoiceModel()).resolves.toMatchObject({ ok: true })
  })

  it('cancels a download, also when nothing is downloading', async () => {
    const f = setup({ downloaded: false })
    await expect(f.service.cancelVoiceModelDownload()).resolves.toMatchObject({ ok: true, data: { cancelled: false } })
    await f.service.downloadVoiceModel()
    await expect(f.service.cancelVoiceModelDownload()).resolves.toMatchObject({
      ok: true, data: { cancelled: true, snapshot: { state: 'not-downloaded', customerMessage: expect.stringContaining('接着下') } },
    })
  })

  it('keeps downloading over an account switch and reports to the new one', async () => {
    const f = setup({ downloaded: false })
    await f.service.downloadVoiceModel()
    await f.service.quiesce()
    f.state.lease = { siteId: 'xm', userId: 8, sessionRevision: 4 }
    f.downloads[0].progress(totalBytes / 2)
    expect(f.events.at(-1)).toMatchObject({ sessionRevision: 4, snapshot: { downloadProgressPercent: 50 } })
    f.state.lease = null
    const count = f.events.length
    f.downloads[0].progress(totalBytes * 0.6)
    expect(f.events).toHaveLength(count)
  })

  it('drops everything when the account changes halfway, and gives the next account nothing', async () => {
    const f = setup()
    const { recorder, stream } = await f.listen()
    f.say('上一个账号说的')
    await f.service.quiesce()
    expect([recorder.destroy.mock.calls.length, stream.cancel.mock.calls.length]).toEqual([1, 1])
    f.state.lease = { siteId: 'xm', userId: 8, sessionRevision: 4 }
    f.events.length = 0
    stream.events.onText('还在来')
    stream.answer('整段')
    vi.advanceTimersByTime(60_000)
    await settle()
    expect(JSON.stringify([f.events, await f.currentState()])).not.toMatch(/上一个账号|还在来|整段/)
    await expect(f.service.stopVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_NOT_LISTENING' } })
  })

  it.each([
    ['another person signed in', { siteId: 'xm', userId: 8, sessionRevision: 4 }],
    ['the other site is used', { siteId: 'api', userId: 7, sessionRevision: 3 }],
    ['the customer signed out', null],
  ] satisfies ReadonlyArray<readonly [string, UiAccountLease | null]>)('closes the microphone by itself when %s', async (_name, lease) => {
    const f = setup()
    const { recorder } = await f.listen()
    f.state.lease = lease
    vi.advanceTimersByTime(1_000)
    expect(recorder.destroy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refuses the text when the account changed while the last words were recognized', async () => {
    const f = setup()
    const { stream } = await f.listen()
    f.say('旧账号')
    const stopping = f.service.stopVoiceInput()
    await settle()
    f.state.lease = { siteId: 'xm', userId: 8, sessionRevision: 4 }
    stream.answer('旧账号说的话')
    await expect(stopping).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.transcripts().some(([, final]) => final)).toBe(false)
  })

  it('does not open the microphone for an account that is already gone', async () => {
    const f = setup({ permission: 'ask' })
    f.state.askAnswer = Promise.resolve().then(() => { f.state.lease = { siteId: 'xm', userId: 8, sessionRevision: 4 }; return true })
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.recorders).toHaveLength(0)
  })

  it('drops the dictation when the window is closed halfway', async () => {
    const f = setup()
    const { recorder, stream } = await f.listen()
    f.say('说到一半')
    f.owner('gone')
    expect([recorder.destroy.mock.calls.length, stream.cancel.mock.calls.length, f.watchers.size]).toEqual([1, 1, 0])
    expect(f.transcripts().some(([, final]) => final)).toBe(false)
    await f.listen()
  })

  it('stops opening when the window closes before the microphone is on', async () => {
    const f = setup({ microphone: 'waits' })
    const starting = f.service.startVoiceInput()
    await settle()
    f.owner('gone')
    await expect(starting).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_NOT_LISTENING' } })
    expect(f.recorders[0].destroy).toHaveBeenCalledTimes(1)
    f.recorders[0].events.onStarted()
    expect((await f.currentState()).state).toBe('ready')
  })

  it('never opens the microphone when the window was put away while the system was still asking', async () => {
    const f = setup({ permission: 'ask', platform: 'macos' })
    let answer: (allowed: boolean) => void = () => undefined
    f.state.askAnswer = new Promise((resolve) => { answer = resolve })
    const starting = f.service.startVoiceInput()
    await settle()
    expect(f.watchers.size).toBe(1)
    f.owner('away')
    // 又打开了也一样：客户点允许的时候，这一次已经不算了。
    answer(true)
    await expect(starting).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_INPUT_UNAVAILABLE', customerMessage: '星芒收起来了，听写已停下。' } })
    expect([f.recorders.length, f.streams.length, f.watchers.size]).toEqual([0, 0, 0])
    expect(await f.currentState()).toMatchObject({ state: 'ready', customerMessage: '星芒收起来了，听写已停下。' })
    f.state.askAnswer = Promise.resolve(true)
    await f.listen()
  })

  it('looks at the window itself right before the microphone opens, even when nobody told it', async () => {
    const f = setup({ permission: 'ask', platform: 'macos' })
    f.state.askAnswer = Promise.resolve().then(() => { f.state.visible = false; return true })
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_INPUT_UNAVAILABLE' } })
    expect([f.recorders.length, f.watchers.size]).toEqual([0, 0])
  })

  it.each(['allowed', 'ask'] satisfies readonly MicrophonePermission[])('does not start behind a window that is already put away (permission: %s)', async (permission) => {
    const f = setup({ permission })
    f.state.visible = false
    const ask = vi.fn(async () => true)
    Object.defineProperty(f.state, 'askAnswer', { get: ask })
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_INPUT_UNAVAILABLE' } })
    expect(ask).not.toHaveBeenCalled()
    expect([f.recorders.length, f.watchers.size]).toEqual([0, 0])
  })

  it('stops opening when the window is put away before the microphone is on', async () => {
    const f = setup({ microphone: 'waits' })
    const starting = f.service.startVoiceInput()
    await settle()
    f.owner('away')
    await expect(starting).resolves.toMatchObject({ ok: false, error: { customerMessage: '星芒收起来了，听写已停下。' } })
    expect([f.recorders[0].destroy.mock.calls.length, f.watchers.size]).toEqual([1, 0])
  })

  it('keeps what was said when the window is hidden or the computer is locked', async () => {
    const f = setup()
    const { stream } = await f.listen()
    f.say('先说到这')
    f.owner('away')
    f.owner('away')
    await settle()
    stream.answer('先说到这。')
    await settle()
    expect(f.transcripts().at(-1)).toEqual(['先说到这。', true])
    expect(await f.currentState()).toMatchObject({ state: 'ready', customerMessage: expect.stringContaining('收起来') })
  })

  it.each([
    ['crashed', /识别中断了，前面的字/, '前面说的'], ['stalled', /识别中断了，前面的字/, '前面说的'], ['failed', /请再说一次/, ''],
  ] satisfies ReadonlyArray<readonly [RecognizerFailure, RegExp, string]>)('keeps the words it has when recognition %s', async (reason, message, text) => {
    const f = setup()
    const { stream, recorder } = await f.listen()
    if (text) f.say(text)
    stream.fail(reason)
    await settle()
    expect(recorder.destroy).toHaveBeenCalledTimes(1)
    expect(f.transcripts().at(-1)).toEqual([text, true])
    const state = await f.currentState()
    expect(state).toMatchObject({ state: 'ready', customerMessage: expect.stringMatching(message) })
    expect(state.customerMessage).not.toMatch(/native|0x/)
    await f.listen()
  })

  it('keeps the words it has when only the last pass fails', async () => {
    const f = setup()
    const { stream } = await f.listen()
    f.say('都听见了')
    const stopping = f.service.stopVoiceInput()
    await settle()
    stream.fail('stalled')
    await expect(stopping).resolves.toMatchObject({ ok: true, data: { transcript: '都听见了', cancelled: false } })
  })

  it.each([['before', false], ['after', true]])('asks for a new download when the voice package is damaged, found %s the microphone opened', async (_name, started) => {
    const f = setup({ microphone: started ? 'opens' : 'waits' })
    if (started) {
      await f.listen()
      f.streams[0].fail('model-damaged')
      await settle()
    } else {
      const starting = f.service.startVoiceInput()
      await settle()
      f.streams[0].fail('model-damaged')
      await expect(starting).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_MODEL_NOT_DOWNLOADED', customerMessage: '语音包损坏，请重新下载。' } })
    }
    expect(f.removed).toHaveBeenCalledTimes(1)
    expect(await f.currentState()).toMatchObject({ state: 'not-downloaded', customerMessage: expect.stringContaining('重新下载') })
  })

  it('keeps what was said when the microphone is unplugged', async () => {
    const f = setup()
    const { recorder, stream } = await f.listen()
    f.say('拔掉之前')
    recorder.events.onLost('unplugged')
    await settle()
    stream.answer('拔掉之前')
    await settle()
    expect(f.transcripts().at(-1)).toEqual(['拔掉之前', true])
    expect((await f.currentState()).customerMessage).toContain('麦克风断开')
  })

  it('stops by itself at the longest duration', async () => {
    const f = setup()
    const { stream, recorder } = await f.listen()
    for (let elapsed = 0; elapsed < maximumDictationMs; elapsed += 10_000) {
      expect(recorder.stop).not.toHaveBeenCalled()
      f.say(`第 ${elapsed} 毫秒`)
      vi.advanceTimersByTime(10_000)
    }
    await settle()
    expect(recorder.stop).toHaveBeenCalledTimes(1)
    stream.answer('五分钟的话')
    await settle()
    expect(f.transcripts().at(-1)).toEqual(['五分钟的话', true])
    expect((await f.currentState()).customerMessage).toContain('5 分钟')
  })

  it.each([[true, /30 秒没听到/], [false, /静音/]])('stops by itself when nobody speaks (spoke before: %s)', async (spoke, message) => {
    const f = setup()
    const { stream, recorder } = await f.listen()
    if (spoke) f.say('就这一句')
    vi.advanceTimersByTime(silenceLimitMs + 1_000)
    await settle()
    expect(recorder.stop).toHaveBeenCalledTimes(1)
    stream.answer(spoke ? '就这一句' : '')
    await settle()
    expect((await f.currentState()).customerMessage).toMatch(message)
  })

  it('does not count the time the model needs to load as silence', async () => {
    const f = setup()
    await f.service.startVoiceInput()
    vi.advanceTimersByTime(silenceLimitMs + 5_000)
    await settle()
    expect(f.recorders[0].stop).not.toHaveBeenCalled()
  })

  it('opens the system page for the microphone, and says so when it cannot', async () => {
    const f = setup()
    await expect(f.service.openSystemMicrophoneSettings()).resolves.toMatchObject({ ok: true, data: { opened: true, platform: 'windows' } })
    f.state.settingsOpen = false
    await expect(f.service.openSystemMicrophoneSettings()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_INPUT_UNAVAILABLE' } })
    const linux = setup({ platform: 'linux' })
    linux.state.settingsOpen = false
    await expect(linux.service.openSystemMicrophoneSettings()).resolves.toMatchObject({ ok: true, data: { opened: false, platform: 'linux' } })
  })

  it('says everywhere that it is not open while a part is missing', async () => {
    const f = setup({ open: false })
    expect(f.service.isOpen()).toBe(false)
    const { service } = f
    for (const result of [await service.getVoiceInputState(), await service.downloadVoiceModel(), await service.cancelVoiceModelDownload(),
      await service.openSystemMicrophoneSettings(), await service.startVoiceInput(), await service.stopVoiceInput()]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'VOICE_INPUT_UNAVAILABLE', customerMessage: '语音输入还没开放。', retryable: false } })
    }
    expect([f.recorders.length, f.streams.length, f.downloads.length]).toEqual([0, 0, 0])
  })

  it('needs a signed-in account', async () => {
    const f = setup()
    f.state.lease = null
    await expect(f.service.getVoiceInputState()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('listens to one dictation at a time', async () => {
    const f = setup()
    await f.listen()
    await expect(f.service.startVoiceInput()).resolves.toMatchObject({ ok: false, error: { code: 'VOICE_ALREADY_LISTENING' } })
    expect(f.recorders).toHaveLength(1)
  })

  it('releases the microphone, the recognizer and the download when the app quits', async () => {
    const f = setup()
    const { recorder } = await f.listen()
    await f.service.dispose()
    expect(recorder.destroy).toHaveBeenCalledTimes(1)
    expect(f.disposeRecognizer).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    const downloading = setup({ downloaded: false })
    await downloading.service.downloadVoiceModel()
    await downloading.service.dispose()
    await expect(downloading.service.downloadVoiceModel()).resolves.toMatchObject({ ok: false })
  })
})
