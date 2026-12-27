import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClaudeNativeChatAdapter, type ClaudeNativeChatAdapterDependencies, type ClaudeToolKnowledge } from './adapter'
import { writeFakeClaudeCliScript } from './fake-claude-cli.test-support'
import { createClaudeToolMemory } from './tool-memory'

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const never = new AbortController().signal

describe('what is kept about a tool', () => {
  it('asks once however many are waiting, and again for another copy or after forgetting', async () => {
    const memory = createClaudeToolMemory<string>()
    const answer = deferred<string>()
    const ask = vi.fn(() => answer.promise)
    const waiting = [memory.learn('a', ask, never), memory.learn('a', ask, never)]
    answer.resolve('one')
    expect(await Promise.all(waiting)).toEqual(['one', 'one'])
    expect(await memory.learn('a', ask, never)).toBe('one')
    expect(ask).toHaveBeenCalledTimes(1)
    await memory.learn('b', ask, never)
    memory.forget()
    await memory.learn('b', ask, never)
    expect(ask).toHaveBeenCalledTimes(3)
  })

  it('keeps no answer that was on its way when everything was forgotten', async () => {
    const memory = createClaudeToolMemory<string>()
    const old = deferred<string>()
    const first = memory.learn('a', () => old.promise, never)
    memory.forget()
    old.resolve('old')
    expect(await first).toBe('old')
    expect(await memory.learn('a', async () => 'new', never)).toBe('new')
  })

  it('lets one of those waiting go, and hands the question on when the one who asked is stopped', async () => {
    const memory = createClaudeToolMemory<string>()
    const broken = deferred<string>()
    const first = memory.learn('a', () => broken.promise, never)
    const second = memory.learn('a', async () => 'mine', never)
    const leaving = new AbortController()
    const third = memory.learn('a', async () => 'never asked', leaving.signal)
    leaving.abort(new Error('left'))
    await expect(third).rejects.toThrow('left')
    broken.reject(new Error('stopped'))
    await expect(first).rejects.toThrow('stopped')
    expect(await second).toBe('mine')
  })
})

describe('opening Claude Code', () => {
  function sandbox() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'xm-claude-memory-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const script = writeFakeClaudeCliScript(root)
    const starts = path.join(root, 'starts.txt')
    writeFileSync(starts, '')
    const launcher = path.join(root, 'launcher.cjs')
    writeFileSync(launcher, `
      const what = process.argv.includes('--version') ? 'version' : process.argv.includes('--no-session-persistence') ? 'models' : 'conversation'
      require('node:fs').appendFileSync(${JSON.stringify(starts)}, what + ' ' + process.pid + '\\n')
      if (process.env.FAKE_CLAUDE_STUCK === what) setInterval(() => {}, 1000)
      else require(${JSON.stringify(script)})
    `)
    const toolMemory = createClaudeToolMemory<ClaudeToolKnowledge>()
    const steps: string[] = []
    function adapter(more: Partial<ClaudeNativeChatAdapterDependencies> = {}, env: NodeJS.ProcessEnv = {}) {
      const made = createClaudeNativeChatAdapter({
        resolveCredentials: () => null, tempRootDir: path.join(root, 'settings'), toolMemory,
        resolveCommand: async () => ({ executable: process.execPath, argv: [launcher] }),
        env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'config'), ...env },
        onTiming: (step, milliseconds) => {
          expect(Number.isSafeInteger(milliseconds)).toBe(true)
          steps.push(step)
        },
        ...more,
      })
      cleanups.push(() => made.forceTerminate())
      return made
    }
    const lines = () => readFileSync(starts, 'utf8').split('\n').filter(Boolean).map(line => line.split(' '))
    return { root, launcher, adapter, steps, started: () => lines().map(([what]) => what), pids: () => lines().map(([, pid]) => Number(pid)) }
  }

  function alive(pid: number): boolean {
    try { return process.kill(pid, 0) } catch { return false }
  }

  it('starts it once for a message when the home page has already looked, whatever the folder', async () => {
    const f = sandbox()
    await f.adapter().readOptions()
    expect(f.started()).toEqual(['version', 'models'])
    await f.adapter().readOptions({ projectFolder: f.root })
    await f.adapter().openOrResumeSession({ projectFolder: f.root, permissionMode: 'ask' })
    expect(f.started()).toEqual(['version', 'models', 'conversation'])
    expect(f.steps).toEqual(['find', 'version', 'models', 'find', 'find', 'launch'])
  })

  it('does not ask twice when the message comes while the home page is still looking', async () => {
    const f = sandbox()
    await Promise.all([f.adapter().readOptions(), f.adapter().openOrResumeSession({ projectFolder: f.root, permissionMode: 'ask' })])
    expect(f.started().sort()).toEqual(['conversation', 'models', 'version'])
  })

  it('asks again once the program has been replaced, or the account has changed', async () => {
    const f = sandbox()
    await f.adapter().readOptions()
    writeFileSync(f.launcher, readFileSync(f.launcher, 'utf8') + '\n// updated')
    await f.adapter().readOptions()
    expect(f.started()).toHaveLength(4)
    await f.adapter().close({ reason: 'account-switched' })
    await f.adapter().readOptions()
    expect(f.started()).toHaveLength(6)
  })

  it.each([
    ['version', 'account-switched', 'ACCOUNT_SWITCHED'], ['models', 'account-switched', 'ACCOUNT_SWITCHED'],
    ['version', 'shutdown', 'PROVIDER_UNAVAILABLE'], ['models', 'shutdown', 'PROVIDER_UNAVAILABLE'],
  ] as const)('ends a stuck look at the %s on %s, and leaves no process behind', async (stuck, reason, code) => {
    const f = sandbox()
    const adapter = f.adapter({}, { FAKE_CLAUDE_STUCK: stuck })
    const looking = adapter.readOptions()
    const failed = expect(looking).rejects.toMatchObject({ code })
    await vi.waitFor(() => expect(f.started()).toContain(stuck), { timeout: 10_000 })
    const before = performance.now()
    await adapter.close({ reason })
    await failed
    expect(performance.now() - before).toBeLessThan(5_000)
    await vi.waitFor(() => expect(f.pids().filter(alive)).toEqual([]), { timeout: 5_000 })
    // The next one looks for itself.
    await expect(f.adapter().readOptions()).resolves.toMatchObject({ providerId: 'claude' })
  })
})
