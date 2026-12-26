import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecognizerProcess, RecognizerError, type RecognizerChild } from './recognizer-process'
import { parseRecognizerMessage, parseSpeechAudio, type RecognizerRequest } from './recognizer-protocol'
import { maximumTranscriptLength } from './spoken-text'

class FakeChild implements RecognizerChild<string> {
  readonly sent: Array<{ message: RecognizerRequest, transfer?: string[] }> = []
  readonly listeners = new Map<string, Array<(value: never) => void>>()
  killed = 0

  postMessage(message: RecognizerRequest, transfer?: string[]): void {
    this.sent.push({ message, transfer })
  }

  kill(): boolean {
    this.killed += 1
    return true
  }

  on(event: 'message' | 'exit', listener: (value: never) => void): void {
    this.listeners.set(event, [...this.listeners.get(event) ?? [], listener])
  }

  emit(event: 'message' | 'exit', value: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) (listener as (value: unknown) => void)(value)
  }

  streamId(): string {
    const open = this.sent.filter(({ message }) => message.type === 'open').at(-1)
    return open?.message.type === 'open' ? open.message.streamId : ''
  }
}

function setup() {
  const children: FakeChild[] = []
  const log = vi.fn()
  const recognizer = createRecognizerProcess<string>({
    fork: () => { const child = new FakeChild(); children.push(child); return child },
    engine: { modulesDirectory: 'modules', modelPath: 'model', detectorPath: 'detector' },
    files: [{ path: 'model', bytes: 1, sha256: 'a' }],
    log,
  })
  function events() {
    return { onReady: vi.fn(), onSpeech: vi.fn(), onText: vi.fn(), onFailure: vi.fn() }
  }
  return { children, recognizer, log, events }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('speech recognizer process', () => {
  it('starts on first use, hands over the audio port and returns the final text', async () => {
    const f = setup()
    expect(f.children).toHaveLength(0)
    const events = f.events()
    const stream = f.recognizer.open('port', events)
    const [child] = f.children
    expect(child.sent.map(({ message }) => message.type)).toEqual(['load', 'open'])
    expect(child.sent[1].transfer).toEqual(['port'])
    const streamId = child.streamId()
    child.emit('message', { type: 'loaded' })
    child.emit('message', { type: 'speech', streamId })
    child.emit('message', { type: 'text', streamId, text: '你好' })
    expect([events.onReady.mock.calls.length, events.onSpeech.mock.calls.length]).toEqual([1, 1])
    expect(events.onText).toHaveBeenCalledWith('你好')
    const finishing = stream.finish()
    child.emit('message', { type: 'finished', streamId, text: '你好星芒' })
    await expect(finishing).resolves.toBe('你好星芒')
    expect(events.onFailure).not.toHaveBeenCalled()
  })

  it('keeps the loaded model for the next dictation and frees it after a while', async () => {
    const f = setup()
    const first = f.recognizer.open('one', f.events())
    const [child] = f.children
    child.emit('message', { type: 'loaded' })
    const finishing = first.finish()
    child.emit('message', { type: 'finished', streamId: child.streamId(), text: '' })
    await finishing
    beat(child, 4 * 60_000)
    const events = f.events()
    f.recognizer.open('two', events)
    await Promise.resolve()
    expect(f.children).toHaveLength(1)
    expect(events.onReady).toHaveBeenCalledTimes(1)
    beat(child, 10 * 60_000)
    expect(child.killed).toBe(0)
    child.emit('message', { type: 'cancelled', streamId: child.streamId() })
    beat(child, 5 * 60_000 + 1)
    expect(child.killed).toBe(1)
    expect(events.onFailure).not.toHaveBeenCalled()
  })

  function beat(child: FakeChild, milliseconds: number): void {
    for (let elapsed = 0; elapsed < milliseconds; elapsed += 2_000) {
      vi.advanceTimersByTime(Math.min(2_000, milliseconds - elapsed))
      child.emit('message', { type: 'beat' })
    }
  }

  it.each([
    ['exits', (child: FakeChild) => child.emit('exit', 3221225477), 'crashed'],
    ['cannot load', (child: FakeChild) => child.emit('message', { type: 'load-failed', reason: 'model-damaged', detail: 'x' }), 'model-damaged'],
    ['fails to recognize', (child: FakeChild) => child.emit('message', { type: 'failed', streamId: child.streamId(), detail: 'stuck' }), 'failed'],
    ['stops answering', () => vi.advanceTimersByTime(20_000), 'stalled'],
    ['never finishes loading', (child: FakeChild) => beat(child, 61_000), 'stalled'],
  ])('tells the caller once when the process %s, and starts a new one next time', (_name, breakIt, reason) => {
    const f = setup()
    const events = f.events()
    f.recognizer.open('port', events)
    breakIt(f.children[0])
    expect(events.onFailure).toHaveBeenCalledTimes(1)
    expect((events.onFailure.mock.calls[0][0] as RecognizerError).reason).toBe(reason)
    expect(f.children[0].killed).toBe(1)
    f.children[0].emit('exit', 0)
    expect(events.onFailure).toHaveBeenCalledTimes(1)
    f.recognizer.open('again', f.events())
    expect(f.children).toHaveLength(2)
  })

  it('kills a process that never returns the final text', async () => {
    const f = setup()
    const events = f.events()
    const stream = f.recognizer.open('port', events)
    f.children[0].emit('message', { type: 'loaded' })
    const finishing = stream.finish()
    const outcome = expect(finishing).rejects.toMatchObject({ reason: 'stalled' })
    beat(f.children[0], 41_000)
    await outcome
    expect(f.children[0].killed).toBe(1)
    expect(events.onFailure).not.toHaveBeenCalled()
  })

  it('says nothing after a cancel, and kills a process that ignores it', () => {
    const f = setup()
    const events = f.events()
    const stream = f.recognizer.open('port', events)
    const [child] = f.children
    child.emit('message', { type: 'loaded' })
    events.onReady.mockClear()
    stream.cancel()
    child.emit('message', { type: 'text', streamId: child.streamId(), text: '不该出现' })
    beat(child, 6_000)
    expect(child.killed).toBe(1)
    expect(events.onText).not.toHaveBeenCalled()
    expect(events.onFailure).not.toHaveBeenCalled()
  })

  it('never mixes two dictations: a second one gets its own process while the first is still open', () => {
    const f = setup()
    const first = f.events()
    f.recognizer.open('one', first)
    const firstId = f.children[0].streamId()
    f.recognizer.open('two', f.events())
    expect(f.children).toHaveLength(2)
    expect(f.children[0].killed).toBe(1)
    f.children[0].emit('message', { type: 'text', streamId: firstId, text: '旧的' })
    expect(first.onText).not.toHaveBeenCalled()
  })

  it('leaves no timer behind after dispose', () => {
    const f = setup()
    f.recognizer.open('port', f.events()).cancel()
    f.recognizer.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(f.children[0].killed).toBe(1)
    expect(() => f.recognizer.open('again', f.events())).toThrow()
  })
})

describe('speech process messages', () => {
  it.each([
    null, 'text', [], {}, { type: 'text' }, { type: 'text', streamId: 'a' }, { type: 'text', streamId: 'a', text: 1 },
    { type: 'finished', streamId: '', text: '' }, { type: 'finished', streamId: 'a', text: '字'.repeat(maximumTranscriptLength + 1) },
    { type: 'run', streamId: 'a', text: '' },
  ])('refuses %j', (value) => {
    expect(parseRecognizerMessage(value)).toBeNull()
  })

  it('keeps only the known fields', () => {
    expect(parseRecognizerMessage({ type: 'text', streamId: 'a', text: '字', extra: 1 })).toEqual({ type: 'text', streamId: 'a', text: '字' })
  })

  it.each([null, {}, { type: 'audio' }, { type: 'audio', samples: [1, 2] }, { type: 'audio', samples: new Float32Array(0) },
    { type: 'audio', samples: new Float32Array(16_001) }, { type: 'audio', samples: new Float64Array(10) }])('refuses audio %j', (value) => {
    expect(parseSpeechAudio(value)).toBeNull()
  })
})
