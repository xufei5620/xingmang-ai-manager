import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentError, startAgentProcess, type AgentLoss, type AgentProcess, type AgentProcessOptions } from './agent-process'
import { createFakeAgentChild, createFakeWorld, fakeAgentProgramPath, type FakeAgentChild, type FakeWorld } from './fake-agent.test-support'
import type { AgentTarget } from './protocol'

const target: AgentTarget = {
  windowId: '1001', processId: 4200, processStartedAt: '133700000000000000', program: 'd:\\inventory\\inventory.exe', signer: 'CN=Sample Software Ltd', digest: null,
}
const observe = { op: 'observe', target, params: { at: null } } as const

const started: ChildProcess[] = []
afterEach(() => { for (const child of started.splice(0)) child.kill('SIGKILL') })

function codeOf(error: unknown): string {
  return error instanceof AgentError ? error.code : `not an AgentError: ${String(error)}`
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

async function connect(change: Partial<FakeWorld> = {}, options: { beatMs?: number } & Partial<AgentProcessOptions> = {}): Promise<{ agent: AgentProcess, child: FakeAgentChild, world: FakeWorld, losses: AgentLoss[], inputs: boolean[] }> {
  const { beatMs, ...rest } = options
  const world = createFakeWorld(change)
  const child = createFakeAgentChild(world, { beatMs })
  const losses: AgentLoss[] = []
  const inputs: boolean[] = []
  const agent = await startAgentProcess({
    launch: () => child, hostProcessId: process.pid, onCustomerInput: (escape) => inputs.push(escape), onGone: (loss) => losses.push(loss), ...rest,
  })
  return { agent, child, world, losses, inputs }
}

function startProgram(mode: string, options: Partial<AgentProcessOptions> = {}): { launched: Promise<AgentProcess>, child: ChildProcess, losses: AgentLoss[], exited: Promise<void> } {
  const child = spawn(process.execPath, [fakeAgentProgramPath, mode], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  started.push(child)
  const losses: AgentLoss[] = []
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const launched = startAgentProcess({ launch: () => child, hostProcessId: process.pid, onCustomerInput: () => undefined, onGone: (loss) => losses.push(loss), ...options })
  return { launched, child, losses, exited }
}

describe('helper process over in-memory pipes', () => {
  it('shakes hands, then answers one request after another', async () => {
    const { agent, world } = await connect()
    expect(agent.hello).toMatchObject({ protocol: 1, elevated: false })
    expect((await agent.request({ op: 'list_windows', params: {} })).windows).toHaveLength(1)
    expect((await agent.request(observe)).window.title).toBe('出库单 - 进销存')
    expect(world.requests.map(({ op, seq }) => [seq, op])).toEqual([[1, 'hello'], [2, 'list_windows'], [3, 'observe']])
    await agent.close()
  })

  it('does not hand over a helper that speaks another version', async () => {
    const world = createFakeWorld({ hello: { protocol: 2, version: '0.2.0', elevated: false, permissions: null } })
    const child = createFakeAgentChild(world)
    const losses: AgentLoss[] = []
    await expect(startAgentProcess({ launch: () => child, hostProcessId: 1, onCustomerInput: () => undefined, onGone: (loss) => losses.push(loss) })).rejects.toBeInstanceOf(AgentError)
    expect(child.hasExited()).toBe(true)
    expect(losses).toEqual([])
  })

  it('reports a helper that cannot be started', async () => {
    const launch = (): never => { throw new Error('ENOENT') }
    expect(codeOf(await startAgentProcess({ launch, hostProcessId: 1, onCustomerInput: () => undefined, onGone: () => undefined }).catch((error: unknown) => error))).toBe('agent_gone')
  })

  it('keeps a single request in flight and refuses a second one on the spot', async () => {
    let release = (): void => undefined
    const { agent, world } = await connect({ before: ({ op }) => op === 'observe' ? new Promise<void>((resolve) => { release = resolve }) : undefined })
    const first = agent.request(observe)
    expect(codeOf(await agent.request(observe).catch((error: unknown) => error))).toBe('busy')
    release()
    await expect(first).resolves.toMatchObject({ kind: 'observation' })
    expect(world.requests.filter(({ op }) => op === 'observe')).toHaveLength(1)
    await agent.close()
  })

  it('passes on the reason when the helper refuses', async () => {
    const { agent, losses } = await connect({ before: ({ op }) => op === 'observe' ? 'target_gone' : undefined })
    expect(codeOf(await agent.request(observe).catch((error: unknown) => error))).toBe('target_gone')
    expect(losses).toEqual([])
    await agent.close()
  })

  it.each([
    ['a line that is not JSON', 'oops\n'],
    ['an answer nobody asked for', '{"seq":9,"id":"cu-9","ok":true,"payload":{"kind":"ack"}}\n'],
    ['the right number with another id', '{"seq":2,"id":"cu-7","ok":true,"payload":{"kind":"ack"}}\n'],
    ['an answer of another kind', '{"seq":2,"id":"cu-2","ok":true,"payload":{"kind":"ack"}}\n'],
    ['an unknown event', '{"event":"hello"}\n'],
  ])('ends the helper at once after %s', async (_name, line) => {
    const { agent, child, losses } = await connect({ ignore: ({ op }) => op === 'observe' })
    const answer = agent.request(observe).catch((error: unknown) => codeOf(error))
    child.agent.raw(line)
    expect(await answer).toBe('agent_gone')
    expect(child.hasExited()).toBe(true)
    expect(losses).toEqual(['malformed'])
    expect(codeOf(await agent.request(observe).catch((error: unknown) => error))).toBe('agent_gone')
  })

  it('ends a helper that goes quiet, and keeps one that keeps beating', async () => {
    const quiet = await connect({}, { beatMs: 0, timing: { beatMs: 20, silenceMs: 80 } })
    const alive = await connect({}, { beatMs: 20, timing: { beatMs: 20, silenceMs: 400 } })
    await pause(600)
    expect(quiet.losses).toEqual(['stalled'])
    expect(quiet.child.hasExited()).toBe(true)
    expect(alive.losses).toEqual([])
    await alive.agent.close()
  })

  it('ends a helper that beats but never answers', async () => {
    const { agent, child, losses } = await connect({ ignore: ({ op }) => op === 'observe' }, { timing: { requestMs: 40 } })
    expect(codeOf(await agent.request(observe).catch((error: unknown) => error))).toBe('agent_gone')
    expect(losses).toEqual(['stalled'])
    expect(child.hasExited()).toBe(true)
  })

  it('stops the step in hand at once and keeps the helper for the next one', async () => {
    let release = (): void => undefined
    const { agent, world, losses } = await connect({ before: ({ op }) => op === 'type_text' ? new Promise<void>((resolve) => { release = resolve }) : undefined })
    const typing = agent.request({ op: 'type_text', target, params: { at: { snapshotId: 's1', ref: 'e2' }, text: '40', replace: true, expect: { role: 'edit', name: '数量' }, confirmed: null } })
      .catch((error: unknown) => codeOf(error))
    const aborted = agent.abort()
    expect(await typing).toBe('aborted')
    await aborted
    release()
    await expect(agent.request(observe)).resolves.toMatchObject({ kind: 'observation' })
    expect(world.actions).toEqual([])
    expect(losses).toEqual([])
    await agent.close()
  })

  it('accepts the interrupted answer arriving late, but only before the stop is confirmed', async () => {
    const { agent, child, losses } = await connect({ ignore: ({ op }) => op === 'observe' || op === 'abort' }, { timing: { abortMs: 400 } })
    const interrupted = agent.request(observe).catch((error: unknown) => codeOf(error))
    const aborted = agent.abort()
    expect(await interrupted).toBe('aborted')
    child.agent.raw('{"seq":2,"id":"cu-2","ok":false,"code":"aborted"}\n{"seq":3,"id":"cu-3","ok":true,"payload":{"kind":"ack"}}\n')
    await aborted
    expect(losses).toEqual([])
    child.agent.raw('{"seq":2,"id":"cu-2","ok":false,"code":"aborted"}\n')
    await pause(20)
    expect(losses).toEqual(['malformed'])
  })

  it('kills a helper that does not stop within 100 ms', async () => {
    const { agent, child, losses } = await connect({ ignore: ({ op }) => op === 'observe' || op === 'abort' })
    const interrupted = agent.request(observe).catch((error: unknown) => codeOf(error))
    const began = Date.now()
    await agent.abort()
    // 说好的是 300 毫秒以内停住。
    expect(Date.now() - began).toBeLessThan(300)
    expect(await interrupted).toBe('aborted')
    expect(child.hasExited()).toBe(true)
    expect(losses).toEqual(['stalled'])
  })

  it('reports the customer moving the mouse and pressing Esc', async () => {
    const { agent, child, inputs } = await connect()
    child.agent.customerInput()
    child.agent.customerInput(true)
    await pause(20)
    expect(inputs).toEqual([false, true])
    await agent.close()
  })

  it('reports a helper that dies midway, once, and says nothing when closed on purpose', async () => {
    const died = await connect({ ignore: ({ op }) => op === 'observe' })
    const answer = died.agent.request(observe).catch((error: unknown) => codeOf(error))
    died.child.die()
    expect(await answer).toBe('agent_gone')
    await pause(20)
    expect(died.losses).toEqual(['exited'])

    const closed = await connect({ ignore: ({ op }) => op === 'abort' })
    await closed.agent.close()
    await closed.agent.close()
    expect(closed.child.hasExited()).toBe(true)
    expect(closed.losses).toEqual([])
  })
})

describe('helper process as a real child program', () => {
  it('starts, beats, answers and is gone after closing', async () => {
    const { launched, losses, exited } = startProgram('normal', { timing: { beatMs: 200, silenceMs: 2_000 } })
    const agent = await launched
    await expect(agent.request(observe)).resolves.toMatchObject({ kind: 'observation' })
    await agent.close()
    await exited
    expect(losses).toEqual([])
  })

  it('kills one that ignores the stop, and notices one that quits or talks nonsense', async () => {
    const deaf = startProgram('deaf')
    const slow = (await deaf.launched).request(observe).catch((error: unknown) => codeOf(error))
    const began = Date.now()
    await (await deaf.launched).abort()
    expect(Date.now() - began).toBeLessThan(400)
    expect(await slow).toBe('aborted')
    await deaf.exited
    expect(deaf.losses).toEqual(['stalled'])

    const dies = startProgram('dies')
    expect(await (await dies.launched).request(observe).catch((error: unknown) => codeOf(error))).toBe('agent_gone')
    expect(dies.losses).toEqual(['exited'])

    const garbage = startProgram('garbage')
    await garbage.launched
    await garbage.exited
    expect(garbage.losses).toEqual(['malformed'])
  })

  it('does not blame the helper for an answer the main process was too busy to read', async () => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xm-cu-busy-'))
    const counted = fs.openSync(path.join(directory, 'answers'), 'w')
    const child = spawn(process.execPath, [fakeAgentProgramPath, 'counted'], { stdio: ['pipe', 'pipe', counted], windowsHide: true })
    started.push(child)
    const gone = new Promise<void>((resolve) => child.once('close', () => resolve()))
    const losses: AgentLoss[] = []
    const limitMs = 50
    let answers = 0
    /**
     * Nothing else runs in the main process until the limit is over and the answer is in the pipe, however long this machine takes for it.
     * A fixed pause would only be a race with the helper.
     */
    function isBusyUntilAnswered(): void {
      answers += 1
      const from = Date.now()
      while (Date.now() - from < 2 * limitMs || (fs.fstatSync(counted).size < answers && Date.now() - from < 20_000)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      expect(fs.fstatSync(counted).size).toBe(answers)
    }
    try {
      const launched = startAgentProcess({
        launch: () => child, hostProcessId: process.pid, onCustomerInput: () => undefined, onGone: (loss) => losses.push(loss), timing: { requestMs: limitMs, abortMs: limitMs },
      })
      // The handshake has a limit like any other question.
      isBusyUntilAnswered()
      const agent = await launched
      for (const ask of [() => agent.abort(), () => agent.request(observe), () => agent.abort()]) {
        const answered = ask()
        isBusyUntilAnswered()
        await answered
        expect(losses).toEqual([])
      }
      const last = agent.request(observe)
      isBusyUntilAnswered()
      await expect(last).resolves.toMatchObject({ kind: 'observation' })
      await agent.close()
      expect(losses).toEqual([])
    } finally {
      child.kill('SIGKILL')
      await gone
      fs.closeSync(counted)
      await fs.promises.rm(directory, { recursive: true, force: true })
    }
  })

  it('leaves no helper behind when the main process is killed', async () => {
    // 中间这个程序扮主进程：起一个假助手，把它的进程号报出来，然后被强行结束。真助手写好以后，同一条用例换成它再跑一遍。
    const host = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process')
      const child = spawn(process.execPath, [process.argv[1], 'normal'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      console.log(child.pid)
      setInterval(() => undefined, 1000)
    `, fakeAgentProgramPath], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    started.push(host)
    const helperId = Number(await new Promise<string>((resolve) => host.stdout.once('data', (chunk: Buffer) => resolve(chunk.toString()))))
    const isAlive = (): boolean => {
      try {
        process.kill(helperId, 0)
        return true
      } catch {
        return false
      }
    }
    expect(isAlive()).toBe(true)
    await pause(300)
    host.kill('SIGKILL')
    for (let waited = 0; isAlive() && waited < 5_000; waited += 50) await pause(50)
    expect(isAlive()).toBe(false)
  })
})
