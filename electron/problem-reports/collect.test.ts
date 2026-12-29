import fs from 'node:fs'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as space from '../disk-space'
import { buildProblemCode, problemPlans } from './codes'
import { collectProblem, type ProblemEvidence } from './collect'
import type { ProblemIdentity, ProblemKind } from './types'

function failure(kind: ProblemKind): ProblemIdentity {
  if (kind === 'install' || kind === 'toolUpdate') return { kind, target: 'codex', step: 'download', reason: 'unknown' }
  return { kind, target: 'codex', reason: 'unknown' }
}

function reading(availableBytes: number) {
  return { availableBytes, totalBytes: 10 ** 10, measuredPath: process.cwd(), deviceId: 23 }
}

function scan(installed: boolean, age = 0) {
  return {
    checkedAt: new Date(Date.now() - age).toISOString(),
    clis: { codex: { installed } },
    runtime: { node: { installed: true } },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('collectProblem', () => {
  it('uses the failed operation without attributing conflicting evidence to one cause', async () => {
    const problem = { kind: 'login', target: 'app', reason: 'unknown' } as const
    expect(await collectProblem(problem, { network: 'certDate' })).toEqual({
      code: 'P05-app-cert',
      checks: { network: 'bad', route: 'na', auth: 'na' },
    })
    expect(await collectProblem(problem, { network: 'certDate', authenticated: false })).toEqual({
      code: 'P05-app-unk',
      checks: { network: 'bad', route: 'na', auth: 'bad' },
    })
  })

  it('does not blame authentication when another failure has no matching reason code', async () => {
    const problem = { kind: 'login', target: 'app', reason: 'unknown' } as const
    expect(await collectProblem(problem, { authenticated: false })).toEqual({
      code: 'P05-app-auth', checks: { network: 'na', route: 'na', auth: 'bad' },
    })
    expect(await collectProblem(problem, { network: 'serviceUnavailable', authenticated: false })).toEqual({
      code: 'P05-app-unk', checks: { network: 'bad', route: 'na', auth: 'bad' },
    })
    expect(await collectProblem({ ...problem, reason: 'authentication' }, { route: 'intercepted' })).toEqual({
      code: 'P05-app-unk', checks: { network: 'na', route: 'bad', auth: 'na' },
    })
  })

  it('preserves a clean exit check without repeating a contradictory crash or hang diagnosis', async () => {
    const problem = { kind: 'exit', target: 'app', reason: 'crash' } as const
    expect(await collectProblem(problem, { exit: 'crash' })).toEqual({
      code: 'P12-app-crash', checks: { exit: 'bad', update: 'na' },
    })
    for (const reason of ['crash', 'hang'] as const) {
      expect(await collectProblem({ ...problem, reason }, { exit: 'clean' })).toEqual({
        code: 'P12-app-unk', checks: { exit: 'ok', update: 'na' },
      })
    }
  })

  it('returns the exact plan with inconclusive results when no evidence exists', async () => {
    for (const kind of Object.keys(problemPlans) as ProblemKind[]) {
      const plan = problemPlans[kind]
      expect(await collectProblem(failure(kind))).toEqual({
        code: plan.code + (kind === 'install' || kind === 'toolUpdate' ? '-cx-dl-unk' : '-cx-unk'),
        checks: Object.fromEntries(plan.checks.map((check) => [check, 'na'])),
      })
    }
  })

  it('uses positive evidence only for planned checks in every operation', async () => {
    const evidence: ProblemEvidence = {
      osSupported: true, recentScan: async () => scan(true), requiredRuntime: 'node',
      network: 'ok', route: 'ok', authenticated: true, configValid: true,
      storeAvailable: true, languageApplied: true, write: 'ok', exit: 'clean', update: { state: 'current' },
      disk: { directory: process.cwd(), minimumBytes: 123 },
    }
    const read = vi.spyOn(space, 'readDiskSpace').mockResolvedValue(reading(123))
    for (const kind of Object.keys(problemPlans) as ProblemKind[]) {
      const result = await collectProblem(failure(kind), evidence)
      expect(result?.checks, kind).toEqual(Object.fromEntries(problemPlans[kind].checks.map((check) => [check, 'ok'])))
      expect(result?.code).toMatch(/-unk$/)
    }
    expect(read).toHaveBeenCalledTimes(7)
  })

  it.each<[ProblemKind, ProblemEvidence, string]>([
    ['install', { osSupported: false }, 'P01-cx-dl-os'],
    ['toolUpdate', { network: 'offline' }, 'P02-cx-dl-net'],
    ['launch', { requiredRuntime: 'node', recentScan: async () => ({ ...scan(true), runtime: { node: { installed: false } } }) }, 'P03-cx-node'],
    ['configure', { configValid: false }, 'P04-cx-cfg'],
    ['login', { authenticated: false }, 'P05-cx-auth'],
    ['switchRoute', { route: 'proxy', network: 'proxy' }, 'P06-cx-proxy'],
    ['send', { recentScan: async () => scan(false) }, 'P07-cx-miss'],
    ['image', { network: 'dns' }, 'P08-cx-net'],
    ['video', { network: 'timeout' }, 'P09-cx-time'],
    ['store', { storeAvailable: false }, 'P10-cx-store'],
    ['appUpdate', { network: 'tls' }, 'P11-cx-cert'],
    ['exit', { exit: 'crash' }, 'P12-cx-crash'],
    ['language', { languageApplied: false }, 'P13-cx-lang'],
    ['save', { write: 'permission' }, 'P14-cx-perm'],
    ['afterUpdate', { update: { state: 'install-failed', version: '1.0.0' }, configValid: false }, 'P15-cx-cfg'],
    ['payment', { network: 'refused' }, 'P16-cx-net'],
    ['hang', { exit: 'hang' }, 'P17-cx-hang'],
  ])('infers a supported cause from the %s evidence', async (kind, evidence, expected) => {
    expect((await collectProblem(failure(kind), evidence))?.code).toBe(expected)
  })

  it('keeps failures with no matching cause, including an update that downloaded but did not install', async () => {
    expect(await collectProblem(failure('afterUpdate'), { update: { phase: 'downloaded', failedStep: 'install' } })).toEqual({
      code: 'P15-cx-unk', checks: { update: 'bad', tool: 'na', config: 'na', exit: 'na' },
    })
    expect(await collectProblem(failure('toolUpdate'), { network: 'proxy' })).toEqual({
      code: 'P02-cx-dl-unk', checks: { os: 'na', tool: 'na', network: 'bad', disk: 'na' },
    })
    expect((await collectProblem(failure('payment'), { network: 'serviceUnavailable' }))?.code).toBe('P16-cx-unk')
  })

  it('agrees on a pending download and a failed install across both update sources', async () => {
    const problem = failure('appUpdate')
    for (const attempted of [false, true]) {
      const snapshot = await collectProblem(problem, { update: { phase: 'downloaded', failedStep: attempted ? 'install' : null } })
      const usage = await collectProblem(problem, { update: { state: attempted ? 'install-failed' : 'downloaded', version: '1.0.1' } })
      expect(snapshot?.checks.update).toBe(attempted ? 'bad' : 'ok')
      expect(usage).toEqual(snapshot)
    }
  })

  it.each(['codex', 'grok'] as const)('does not report an unrecognized %s installation as usable', async (target) => {
    const recentScan = async () => ({
      checkedAt: new Date().toISOString(),
      clis: { [target]: { installed: true, unrecognizedInstall: true } },
    })
    const problem = { kind: 'launch', target, reason: 'unknown' } as const
    expect((await collectProblem(problem, { recentScan }))?.checks.tool).toBe('bad')
  })

  it('reuses one successful, fresh scan, without assuming that a first install needed the tool beforehand', async () => {
    vi.useFakeTimers()
    const recentScan = vi.fn(async () => scan(false, 60_000))
    expect(await collectProblem({ kind: 'install', target: 'codex', step: 'download', reason: 'interrupted' },
      { recentScan, requiredRuntime: 'node' })).toEqual({
      code: 'P01-cx-dl-cut', checks: { os: 'na', runtime: 'ok', tool: 'bad', disk: 'na' },
    })
    expect(recentScan).toHaveBeenCalledExactlyOnceWith(60_000)
    for (const snapshot of [scan(false, 60_001), scan(false, -1), { ...scan(false), checkedAt: 'invalid' },
      { ...scan(false), cachedAt: new Date().toISOString() }, { ...scan(false), clis: { codex: { installed: false, detectionFailed: true } } }]) {
      const result = await collectProblem(failure('launch'), { recentScan: async () => snapshot })
      expect(result?.checks.tool).toBe('na')
      expect(result?.code).toBe('P03-cx-unk')
    }
    const desktop = { kind: 'launch', target: 'codexDesktop', reason: 'unknown' } as const
    const snapshot = { ...scan(true), desktopApps: { codex: { installed: false } } }
    expect((await collectProblem(desktop, { recentScan: async () => snapshot }))?.code).toBe('P03-cdx-miss')
  })

  it('does not inspect anything for rejected identities or unrelated sources for login', async () => {
    const read = vi.spyOn(space, 'readDiskSpace').mockResolvedValue(null)
    const recentScan = vi.fn(async () => scan(true))
    const evidence = { recentScan, disk: { directory: process.cwd() }, osSupported: false }
    for (const patch of [{ reason: 'cancelled' }, { kind: 'constructor' }, { target: 'opencode' }, { step: '__proto__' }]) {
      expect(await collectProblem({ ...failure('install'), ...patch } as ProblemIdentity, evidence)).toBeNull()
    }
    expect((await collectProblem(failure('login'), evidence))?.code).toBe('P05-cx-unk')
    expect(recentScan).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('does not wait on an unrelated scan for targets it cannot describe', async () => {
    const recentScan = vi.fn(async () => scan(true))
    for (const target of ['app', 'deepseek', 'antigravity', 'antigravityDesktop', 'claudeDesktop', 'workbuddy'] as const) {
      expect(await collectProblem({ kind: 'language', target, reason: 'unknown' }, { recentScan })).toMatchObject({
        checks: { tool: 'na', language: 'na' },
      })
    }
    expect(recentScan).not.toHaveBeenCalled()
  })

  it('does not infer the cause of a failed config write from an absent tool alone', async () => {
    expect(await collectProblem(failure('configure'), { recentScan: async () => scan(false) })).toEqual({
      code: 'P04-cx-unk', checks: { config: 'na', tool: 'bad', disk: 'na' },
    })
  })

  it('preserves every valid installation reason without evidence and declines conflicting causes', async () => {
    const install = { kind: 'install', target: 'deepseek', step: 'verify', reason: 'integrity' } as const
    expect((await collectProblem(install, { osSupported: false }))?.code).toBe('P01-ds-vf-unk')
    for (const reason of ['interrupted', 'blocked', 'unreachable', 'busy', 'missing-node', 'disk-full', 'permission',
      'integrity', 'timeout', 'unsupported-os', 'unknown'] as const) {
      const input = { ...install, reason }
      expect((await collectProblem(input))?.code).toBe(buildProblemCode(input))
    }
  })

  it('measures just the affected volume once, using the original threshold and not the general warning level', async () => {
    const disk = { directory: process.cwd() }
    const read = vi.spyOn(space, 'readDiskSpace').mockResolvedValue(reading(space.paidGenerationMinimumFreeBytes))
    expect((await collectProblem(failure('install'), { disk }))?.code).toBe('P01-cx-dl-disk')
    expect(read).toHaveBeenCalledExactlyOnceWith(disk.directory, { statfs: expect.any(Function), stat: expect.any(Function) })
    expect((await collectProblem(failure('image'), { disk }))?.checks.disk).toBe('ok')
    read.mockResolvedValue(reading(space.paidGenerationMinimumFreeBytes - 1))
    expect((await collectProblem(failure('video'), { disk }))?.code).toBe('P09-cx-disk')
    read.mockResolvedValue(reading(49))
    expect(await collectProblem(failure('save'), { write: 'permission', disk: { ...disk, minimumBytes: 50 } })).toEqual({
      code: 'P14-cx-unk', checks: { write: 'bad', disk: 'bad' },
    })
    for (const kind of ['configure', 'appUpdate', 'save'] as const) {
      expect((await collectProblem(failure(kind), { disk }))?.checks.disk).toBe('na')
    }
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('keeps independent results on exceptions or unreadable space', async () => {
    const read = vi.spyOn(space, 'readDiskSpace').mockRejectedValueOnce(new Error('private detail'))
      .mockResolvedValueOnce(null).mockResolvedValueOnce(reading(NaN)).mockResolvedValueOnce(reading(-1))
    for (let run = 0; run < 4; run++) {
      const recentScan = vi.fn(() => { throw new Error('failed') })
      expect(await collectProblem(failure('install'), {
        osSupported: false, recentScan, requiredRuntime: 'node', disk: { directory: process.cwd() },
      })).toEqual({ code: 'P01-cx-dl-os', checks: { os: 'bad', tool: 'na', runtime: 'na', disk: 'na' } })
      expect(recentScan).toHaveBeenCalledTimes(1)
    }
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('expires a shared pending scan at 250 ms and never changes the returned checks', async () => {
    vi.useFakeTimers()
    const recentScan = vi.fn(() => new Promise<ReturnType<typeof scan>>((resolve) => {
      setTimeout(() => resolve(scan(false)), 251)
    }))
    const settled = vi.fn()
    const pending = collectProblem(failure('launch'), { recentScan, requiredRuntime: 'node', osSupported: true }).then(settled)
    await vi.advanceTimersByTimeAsync(249)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const expected = { code: 'P03-cx-unk', checks: { os: 'ok', runtime: 'time', tool: 'time', config: 'na' } }
    expect(settled).toHaveBeenCalledExactlyOnceWith(expected)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(settled).toHaveBeenCalledExactlyOnceWith(expected)
    expect(recentScan).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('starts disk and scan together and retains completed results at the 1500 ms group deadline', async () => {
    vi.useFakeTimers()
    const read = vi.spyOn(space, 'readDiskSpace').mockImplementation(() =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 1501)))
    const recentScan = vi.fn(() => new Promise<ReturnType<typeof scan>>((resolve) => {
      setTimeout(() => resolve(scan(true)), 1499)
    }))
    const settled = vi.fn()
    const pending = collectProblem(failure('toolUpdate'), { network: 'timeout', recentScan, disk: { directory: process.cwd() } }).then(settled)
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(1)
    expect(recentScan).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1499)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledExactlyOnceWith({
      code: 'P02-cx-dl-time', checks: { os: 'na', tool: 'ok', network: 'bad', disk: 'time' },
    })
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(vi.getTimerCount()).toBe(0)
  })

  it('skips collection after opt-out and promptly drops in-flight results', async () => {
    vi.useFakeTimers()
    const read = vi.spyOn(space, 'readDiskSpace').mockImplementation(() => new Promise(() => undefined))
    const controller = new AbortController()
    const evidence = { disk: { directory: process.cwd() } }
    const settled = vi.fn()
    const pending = collectProblem(failure('image'), evidence, controller.signal).then(settled)
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledExactlyOnceWith(null)
    await pending
    expect(await collectProblem(failure('image'), evidence, controller.signal)).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['opt-out', 'missing'], ['opt-out', 'found'],
    ['deadline', 'missing'], ['deadline', 'found'],
  ])('starts no more disk reads after %s when the pending path is %s', async (stop, pathResult) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const delay = stop === 'opt-out' ? 1 : 1501
    const statfs = vi.spyOn(fs.promises, 'statfs').mockRejectedValue(new Error('unexpected retry'))
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
        if (pathResult === 'missing') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return { type: 0, bsize: 1, blocks: 1, bfree: 0, bavail: 0, files: 0, ffree: 0 }
      })
    const stat = vi.spyOn(fs.promises, 'stat').mockRejectedValue(new Error('unexpected device lookup'))
    const settled = vi.fn()
    const pending = collectProblem(failure('image'), {
      disk: { directory: process.cwd() }, authenticated: true,
    }, controller.signal).then(settled)
    expect(statfs).toHaveBeenCalledExactlyOnceWith(process.cwd())
    if (stop === 'opt-out') controller.abort()
    await vi.advanceTimersByTimeAsync(delay - 1)
    const expected = stop === 'opt-out' ? null : {
      code: 'P08-cx-unk', checks: { network: 'na', auth: 'ok', disk: 'time' },
    }
    expect(settled).toHaveBeenCalledExactlyOnceWith(expected)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(statfs).toHaveBeenCalledTimes(1)
    expect(stat).not.toHaveBeenCalled()
    expect(settled).toHaveBeenCalledExactlyOnceWith(expected)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not probe nonlocal or relative directories or read extra fields on the operation', async () => {
    const read = vi.spyOn(space, 'readDiskSpace').mockResolvedValue(null)
    const problem = {
      ...failure('image'),
      get detail(): string { throw new Error('must not read') },
    }
    for (const directory of ['', '.', 'folder', '//remote/share', '\\\\remote\\share', 'https://example.invalid/']) {
      expect((await collectProblem(problem, { disk: { directory } }))?.checks.disk).toBe('na')
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('emits only bounded plan tokens for arbitrary private text and malformed conclusions', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ unit: 'binary' }), async (text) => {
      const extra = { summary: text, path: text, name: text, account: text, error: text }
      const problem = { ...failure('send'), ...extra }
      const evidence = {
        ...extra,
        network: '/' + text,
        authenticated: '/' + text,
        configValid: '/' + text,
        recentScan: async () => ({ ...scan(true), ...extra, clis: { codex: { installed: true, ...extra } } }),
      }
      // Results may come from older, untyped producers.
      // @ts-expect-error malformed status tokens must be ignored
      expect(await collectProblem(problem, evidence)).toEqual({
        code: 'P07-cx-unk', checks: { network: 'na', auth: 'na', config: 'na', tool: 'ok' },
      })
    }))
  })
})
