import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findSpeechEngine, speechEngineDirectories, speechEnginePackages, transcribePackageVersion } from './engine-package'
import { loadTranscribeEngine, recognizerThreads } from './transcribe-engine'

const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

const request = { modulesDirectory: path.join('app', 'node_modules'), modelPath: 'voice.gguf', detectorPath: 'detector.gguf' }

function fakeLibrary(options: { sampleRate?: number, detectorFails?: boolean } = {}) {
  const log: string[] = []
  function model(name: string) {
    return {
      capabilities: { nativeSampleRate: options.sampleRate ?? 16_000 },
      vadInfo: { sampleRate: 16_000, frameSamples: 512 },
      createSession: ({ nThreads }: { nThreads: number }) => {
        log.push(`session ${nThreads}`)
        return {
          async run() {
            log.push('run start')
            await new Promise((resolve) => setTimeout(resolve, 5))
            log.push('run end')
            return { text: '你好' }
          },
          dispose: () => log.push('session disposed'),
        }
      },
      createVadSession: () => ({
        streamFeed: async () => { log.push('feed'); return { probs: [0.9] } },
        streamFlush: async () => ({ probs: [] }),
        dispose: () => log.push('detector disposed'),
      }),
      dispose: () => log.push(`${name} disposed`),
    }
  }
  return {
    log,
    library: {
      initialize: async () => { log.push('initialize') },
      TranscribeModel: {
        async load(file: string, { backend }: { backend: string }) {
          log.push(`load ${file} ${backend}`)
          if (options.detectorFails && file === request.detectorPath) throw new Error('bad detector')
          return model(file)
        },
      },
    },
  }
}

describe('transcribe engine', () => {
  it('loads the library from the application folder only and runs on the processor', async () => {
    const { library, log } = fakeLibrary()
    const requireLibrary = vi.fn(() => library)
    const engine = await loadTranscribeEngine(request, { requireLibrary, logicalProcessors: 16 })
    expect(requireLibrary).toHaveBeenCalledWith(path.join('app', 'node_modules', 'transcribe-cpp', 'dist', 'index.js'))
    expect(log).toEqual(['initialize', 'load voice.gguf cpu', 'load detector.gguf cpu', 'session 8'])
    await expect(engine.transcribe(new Float32Array(10), new AbortController().signal)).resolves.toBe('你好')
  })

  it('never enters the native library twice at once, and frees it only after running calls', async () => {
    const { library, log } = fakeLibrary()
    const engine = await loadTranscribeEngine(request, { requireLibrary: () => library })
    const detector = engine.openDetector()
    log.length = 0
    const signal = new AbortController().signal
    const running = Promise.all([engine.transcribe(new Float32Array(1), signal), detector.feed(new Float32Array(1)), engine.transcribe(new Float32Array(1), signal)])
    detector.close()
    engine.dispose()
    await running
    await vi.waitFor(() => expect(log).toContain('voice.gguf disposed'))
    expect(log).toEqual(['run start', 'run end', 'feed', 'run start', 'run end', 'detector disposed',
      'session disposed', 'detector.gguf disposed', 'voice.gguf disposed'])
  })

  it('skips recognition nobody is waiting for', async () => {
    const { library, log } = fakeLibrary()
    const engine = await loadTranscribeEngine(request, { requireLibrary: () => library })
    await expect(engine.transcribe(new Float32Array(1), AbortSignal.abort())).resolves.toBe('')
    expect(log).not.toContain('run start')
  })

  it.each([
    ['an unknown library', { requireLibrary: () => ({}) }, /接口对不上/],
    ['another sample rate', { requireLibrary: () => fakeLibrary({ sampleRate: 8_000 }).library }, /采样率/],
  ])('refuses %s', async (_name, parts, message) => {
    await expect(loadTranscribeEngine(request, parts)).rejects.toThrow(message)
  })

  it('frees the first model when the second one cannot load', async () => {
    const { library, log } = fakeLibrary({ detectorFails: true })
    await expect(loadTranscribeEngine(request, { requireLibrary: () => library })).rejects.toThrow('bad detector')
    expect(log).toContain('voice.gguf disposed')
  })

  it.each([[2, 2], [4, 4], [8, 4], [12, 6], [16, 8], [32, 8]])('uses a bounded number of threads for %i processors', (processors, threads) => {
    expect(recognizerThreads(processors)).toBe(threads)
  })
})

describe('speech engine package', () => {
  async function install(names: readonly string[], version = transcribePackageVersion): Promise<string> {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xm-speech-engine-'))
    directories.push(root)
    for (const name of names) {
      const directory = path.join(root, ...name.split('/'))
      await fs.promises.mkdir(directory, { recursive: true })
      await fs.promises.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, version }))
    }
    return root
  }

  it('counts as available only when every package is there', async () => {
    const packages = speechEnginePackages('win32', 'x64')
    expect(packages).toHaveLength(4)
    const complete = await install(packages)
    expect(findSpeechEngine([complete], 'win32', 'x64')).toBe(complete)
    expect(findSpeechEngine([await install(packages.slice(1))], 'win32', 'x64')).toBeNull()
    expect(findSpeechEngine([await install(packages, '0.7.0')], 'win32', 'x64')).toBeNull()
    expect(findSpeechEngine([path.join(complete, 'missing')], 'win32', 'x64')).toBeNull()
  })

  it.each([['win32', 'arm64'], ['win32', 'ia32'], ['freebsd', 'x64']])('has nothing for %s %s', (platform, arch) => {
    expect(speechEnginePackages(platform, arch)).toEqual([])
    expect(findSpeechEngine(['anything'], platform, arch)).toBeNull()
  })

  it('looks only inside the application', () => {
    const paths = { resourcesPath: path.join('C:', 'app', 'resources'), appPath: path.join('C:', 'src') }
    expect(speechEngineDirectories({ ...paths, isPackaged: true })).toEqual([path.join('C:', 'app', 'resources', 'node_modules')])
    expect(speechEngineDirectories({ ...paths, isPackaged: false })).toEqual([path.join('C:', 'src', 'node_modules')])
  })
})
