import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { speechSampleRate } from './engine'
import { createFakeEngine, silence, tone, type FakeEngine } from './fake-engine.test-support'
import { serveRecognizer, type RecognizerAudioPort } from './recognizer-host'
import type { RecognizerFile, RecognizerMessage, RecognizerRequest } from './recognizer-protocol'

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** 本机的 MessagePort 直接给数据，Electron 识别进程里的那种包一层 { data }。 */
function audioPort(port: MessagePort): RecognizerAudioPort {
  return {
    on: (event: 'message' | 'close', listener: (event: { data: unknown }) => void) =>
      port.on(event, (data: unknown) => listener({ data })),
    start: () => port.start(),
    close: () => port.close(),
  } as RecognizerAudioPort
}

function setup(options: { engine?: FakeEngine, loadEngine?: () => Promise<FakeEngine>, audioEndMs?: number } = {}) {
  const engine = options.engine ?? createFakeEngine()
  const loadEngine = vi.fn(options.loadEngine ?? (async () => engine))
  const messages: RecognizerMessage[] = []
  let receive: (event: { data: unknown, ports: readonly RecognizerAudioPort[] }) => void = () => undefined
  cleanups.push(serveRecognizer({
    postMessage: (message) => { messages.push(message) },
    on: (_event, listener) => { receive = listener },
  }, { loadEngine, beatMs: 10, audioEndMs: options.audioEndMs }))
  function send(data: RecognizerRequest, ports: readonly RecognizerAudioPort[] = []): void {
    receive({ data, ports })
  }
  function open(streamId: string): MessagePort {
    const { port1, port2 } = new MessageChannel()
    cleanups.push(() => port1.close())
    send({ type: 'open', streamId }, [audioPort(port2)])
    return port1
  }
  return { engine, loadEngine, messages, send, open }
}

function load(files: readonly RecognizerFile[] = []): RecognizerRequest {
  return { type: 'load', files, engine: { modulesDirectory: 'modules', modelPath: 'model', detectorPath: 'detector' } }
}

function speak(port: MessagePort, ...parts: Float32Array[]): void {
  for (const part of parts) {
    for (let offset = 0; offset < part.length; offset += speechSampleRate / 10) {
      port.postMessage({ type: 'audio', samples: part.slice(offset, offset + speechSampleRate / 10) })
    }
  }
}

async function until(messages: readonly RecognizerMessage[], type: RecognizerMessage['type']): Promise<RecognizerMessage> {
  await vi.waitFor(() => expect(messages.some((message) => message.type === type)).toBe(true), { timeout: 5_000 })
  return messages.find((message) => message.type === type)!
}

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xm-speech-host-'))
  cleanups.push(() => fs.promises.rm(directory, { recursive: true, force: true }))
  return directory
}

describe('speech recognizer host', () => {
  it('recognizes audio that arrived before the model finished loading', async () => {
    let ready: () => void = () => undefined
    const engine = createFakeEngine()
    const f = setup({ loadEngine: () => new Promise((resolve) => { ready = () => resolve(engine) }) })
    f.send(load())
    await vi.waitFor(() => expect(f.loadEngine).toHaveBeenCalled())
    const port = f.open('a')
    speak(port, silence(0.4), tone(200, 1), silence(0.8), tone(400, 1))
    port.postMessage({ type: 'end' })
    f.send({ type: 'finish', streamId: 'a' })
    ready()
    expect(await until(f.messages, 'finished')).toEqual({ type: 'finished', streamId: 'a', text: '你好星芒' })
    expect(f.messages.some((message) => message.type === 'speech')).toBe(true)
    expect(f.messages.some((message) => message.type === 'beat')).toBe(true)
  })

  it('waits for the last audio when the stop overtakes it', async () => {
    const f = setup()
    f.send(load())
    const port = f.open('a')
    f.send({ type: 'finish', streamId: 'a' })
    speak(port, silence(0.4), tone(200, 1))
    port.postMessage({ type: 'end' })
    expect(await until(f.messages, 'finished')).toMatchObject({ text: '你好' })
  })

  it('finishes with what it has when the recording window dies without saying so', async () => {
    const f = setup({ audioEndMs: 60 })
    f.send(load())
    const port = f.open('a')
    speak(port, silence(0.4), tone(200, 1))
    await until(f.messages, 'speech')
    f.send({ type: 'finish', streamId: 'a' })
    expect(await until(f.messages, 'finished')).toMatchObject({ text: '你好' })
  })

  it('says nothing more about a cancelled dictation', async () => {
    const f = setup()
    f.send(load())
    const port = f.open('a')
    speak(port, silence(0.4), tone(200, 2))
    f.send({ type: 'cancel', streamId: 'a' })
    await until(f.messages, 'cancelled')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(f.messages.filter((message) => message.type === 'text' || message.type === 'finished' || message.type === 'failed')).toEqual([])
    expect(f.engine.openDetectors()).toBe(0)
  })

  it('reports a dictation that fails halfway', async () => {
    const f = setup({ engine: createFakeEngine({ transcribe: () => { throw new Error('native') } }) })
    f.send(load())
    speak(f.open('a'), silence(0.4), tone(200, 2))
    expect(await until(f.messages, 'failed')).toMatchObject({ streamId: 'a', detail: 'Error: native' })
  })

  it('reports a recognizer that cannot start', async () => {
    const f = setup({ loadEngine: () => Promise.reject(new Error('no library')) })
    f.send(load())
    expect(await until(f.messages, 'load-failed')).toEqual({ type: 'load-failed', reason: 'engine', detail: 'Error: no library' })
  })

  it('never hands a changed model file to the recognizer', async () => {
    const directory = await temporaryDirectory()
    const file = path.join(directory, 'model.gguf')
    await fs.promises.writeFile(file, 'changed bytes')
    const f = setup()
    f.send(load([{ path: file, bytes: 13, sha256: createHash('sha256').update('original byte').digest('hex') }]))
    expect(await until(f.messages, 'load-failed')).toMatchObject({ reason: 'model-damaged' })
    expect(f.loadEngine).not.toHaveBeenCalled()
  })

  it.each([
    ['is missing', async (_file: string) => undefined, 4],
    ['has a different size', async (file: string) => { await fs.promises.writeFile(file, 'longer') }, 4],
    ['is linked from somewhere else', async (file: string) => {
      await fs.promises.writeFile(`${file}.original`, 'data')
      await fs.promises.link(`${file}.original`, file)
    }, 4],
  ])('refuses a model file that %s', async (_name, prepare, bytes) => {
    const file = path.join(await temporaryDirectory(), 'model.gguf')
    await prepare(file)
    const f = setup()
    f.send(load([{ path: file, bytes, sha256: createHash('sha256').update('data').digest('hex') }]))
    expect(await until(f.messages, 'load-failed')).toMatchObject({ reason: 'model-damaged' })
    expect(f.loadEngine).not.toHaveBeenCalled()
  })

  it('loads the recognizer once the files match', async () => {
    const file = path.join(await temporaryDirectory(), 'model.gguf')
    await fs.promises.writeFile(file, 'data')
    const f = setup()
    f.send(load([{ path: file, bytes: 4, sha256: createHash('sha256').update('data').digest('hex') }]))
    await until(f.messages, 'loaded')
    expect(f.loadEngine).toHaveBeenCalledTimes(1)
  })
})
