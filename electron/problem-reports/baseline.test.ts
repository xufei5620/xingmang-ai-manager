import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as localData from '../safe-local-data'
import { installTargetCodes } from '../install-failure-codes'
import { createProblemBaseline, type ProblemBaselineFacts } from './baseline'

const owner = { realmId: 'xm-account', userId: '710321' } as const
const healthy = { version: '0.179.0', location: 'user', language: 'zh-CN', endpoint: 'solov:primary', store: true } as const
const changed = { version: '0.180.0', location: 'system', language: 'en', endpoint: 'official', store: false } as const
const allChanges = ['version', 'location', 'language', 'endpoint', 'store']

describe('problem baseline', () => {
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'xm-problem-baseline-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it('reports only changed fields after a restart and never advances the baseline on failure', async () => {
    const session = createProblemBaseline(directory).activate(owner)
    expect(await session.changesOnFailure('codexDesktop', changed)).toEqual([])
    expect(await readdir(directory)).toEqual([])
    await session.recordSuccess('codexDesktop', healthy)
    expect(await session.changesOnFailure('codexDesktop', changed)).toEqual(allChanges)
    const [file] = await readdir(directory)
    expect(file).toBeDefined()
    const before = await readFile(path.join(directory, file), 'utf8')

    const reopened = createProblemBaseline(directory).activate(owner)
    expect(await reopened.changesOnFailure('codexDesktop', changed)).toEqual(allChanges)
    expect(await reopened.changesOnFailure('codexDesktop', changed)).toEqual(allChanges)
    expect(await reopened.changesOnFailure('codexDesktop', healthy)).toEqual([])
    expect(await readFile(path.join(directory, file), 'utf8')).toBe(before)
  })

  it('keeps independent tools, respects false and counts each known difference once', async () => {
    const session = createProblemBaseline(directory).activate(owner)
    await session.recordSuccess('claude', healthy)
    expect(await session.changesOnFailure('codex', changed)).toEqual([])
    await session.recordSuccess('codex', changed)
    expect(await session.changesOnFailure('claude', { store: false })).toEqual(['store'])
    expect(await session.changesOnFailure('codex', { store: true, version: null })).toEqual(['store'])
    expect(await session.changesOnFailure('codex', { version: '0.179.0', endpoint: 'solov:direct' })).toEqual(['version', 'endpoint'])
    await session.recordSuccess('codex', { version: '0.181.0' })
    expect(await session.changesOnFailure('codex', changed)).toEqual(['version'])
    expect(await session.changesOnFailure('claude', changed)).toEqual(allChanges)
  })

  it('cannot compare across accounts or accept late results from a previous session', async () => {
    const baseline = createProblemBaseline(directory)
    const first = baseline.activate(owner)
    await first.recordSuccess('codex', healthy)
    const second = baseline.activate({ ...owner, userId: '710322' })
    expect(await second.changesOnFailure('codex', changed)).toEqual([])
    await second.recordSuccess('codex', changed)
    await first.recordSuccess('codex', healthy)
    expect(await first.changesOnFailure('codex', changed)).toEqual([])
    expect(await second.changesOnFailure('codex', healthy)).toEqual(allChanges)
    const otherSite = createProblemBaseline(directory).activate({ realmId: 'api-account', userId: '710322' })
    expect(await otherSite.changesOnFailure('codex', healthy)).toEqual([])
  })

  it('invalidates outstanding work immediately and erases the file on opt-out', async () => {
    const baseline = createProblemBaseline(directory)
    const session = baseline.activate(owner)
    await session.recordSuccess('claude', healthy)
    const pending = session.recordSuccess('codex', changed)
    const clearing = baseline.clear()
    await session.recordSuccess('claude', healthy)
    await Promise.all([pending, clearing])
    expect(await session.changesOnFailure('claude', changed)).toEqual([])
    expect(await readdir(directory)).toEqual([])
    expect(await baseline.activate(owner).changesOnFailure('claude', changed)).toEqual([])
  })

  it('does not resurrect the old record after switching away and back without a success', async () => {
    const baseline = createProblemBaseline(directory)
    const first = baseline.activate(owner)
    await first.recordSuccess('grok', healthy)
    baseline.activate({ ...owner, realmId: 'api-account' })
    const current = baseline.activate(owner)
    expect(await current.changesOnFailure('grok', changed)).toEqual([])
    await first.recordSuccess('grok', healthy)
    expect(await createProblemBaseline(directory).activate(owner).changesOnFailure('grok', changed)).toEqual([])
  })

  it('only persists the known categories and never copies arbitrary input to a report', async () => {
    const session = createProblemBaseline(directory).activate(owner)
    const extras = { user: 'somebody@example.invalid', path: 'C:/Users/sample/tool', url: 'https://example.invalid/?q=private' }
    await session.recordSuccess('codex', { ...healthy, ...extras })
    const [file] = await readdir(directory)
    const content = await readFile(path.join(directory, file), 'utf8')
    for (const text of [...Object.values(extras), owner.userId]) expect(content).not.toContain(text)
    await fc.assert(fc.asyncProperty(fc.string({ unit: 'binary' }), async (text) => {
      const raw = 'private/' + text
      const facts = Object.fromEntries(allChanges.map((key) => [key, raw]))
      expect(await session.changesOnFailure('codex', facts)).toEqual([])
      expect(await session.changesOnFailure('codex', { ...changed, [raw]: raw })).toEqual(allChanges)
    }))
  })

  it('never reuses or overwrites a newer file format', async () => {
    const session = createProblemBaseline(directory).activate(owner)
    await session.recordSuccess('codex', healthy)
    const [file] = await readdir(directory)
    const target = path.join(directory, file)
    const future = JSON.stringify({ ...JSON.parse(await readFile(target, 'utf8')), schema: 2 })
    await writeFile(target, future)
    const reopened = createProblemBaseline(directory).activate(owner)
    expect(await reopened.changesOnFailure('codex', changed)).toEqual([])
    await reopened.recordSuccess('codex', changed)
    expect(await readFile(target, 'utf8')).toBe(future)
  })

  it('discards a cold read that finishes after switching away and back to the same account', async () => {
    await createProblemBaseline(directory).activate(owner).recordSuccess('codex', healthy)
    const baseline = createProblemBaseline(directory)
    const old = baseline.activate(owner)
    const late = old.changesOnFailure('codex', changed)
    baseline.activate({ ...owner, userId: '710322' })
    const current = baseline.activate(owner)
    expect(await late).toEqual([])
    expect(await current.changesOnFailure('codex', changed)).toEqual([])
    expect(await readdir(directory)).toEqual([])
  })

  it('keeps working after a failed save, retries identical facts and skips redundant writes', async () => {
    const warn = vi.fn(() => { throw new Error('no logger') })
    const session = createProblemBaseline(directory, warn).activate(owner)
    const write = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockRejectedValueOnce(new Error('private path'))
    await session.recordSuccess('codex', healthy)
    expect(await session.changesOnFailure('codex', changed)).toEqual(allChanges)
    expect(warn.mock.calls).toEqual([['baseline-write']])
    await session.recordSuccess('codex', healthy)
    await session.recordSuccess('codex', healthy)
    expect(write).toHaveBeenCalledTimes(2)
    expect(await createProblemBaseline(directory).activate(owner).changesOnFailure('codex', changed)).toEqual(allChanges)
  })

  it('does not retain untrusted identities or accept stale operations after an invalid switch', async () => {
    const baseline = createProblemBaseline(directory)
    const old = baseline.activate(owner)
    await old.recordSuccess('codex', healthy)
    const invalid = baseline.activate({ ...owner, userId: 'not-an-id' })
    await invalid.recordSuccess('codex', changed)
    expect(await old.changesOnFailure('codex', changed)).toEqual([])
    expect(await invalid.changesOnFailure('codex', healthy)).toEqual([])
    expect(await baseline.activate(owner).changesOnFailure('codex', changed)).toEqual([])
  })

  it('ignores malformed, inherited or unrelated fields and recognizes exact prereleases and desktop versions', async () => {
    const session = createProblemBaseline(directory).activate(owner)
    await session.recordSuccess('deepseek', { ...healthy, version: 'v0.4.0-rc.1' })
    expect(await session.changesOnFailure('deepseek', { version: '0.4.0-rc.1' })).toEqual([])
    expect(await session.changesOnFailure('deepseek', { version: '0.4.0' })).toEqual(['version'])
    expect(await session.changesOnFailure('deepseek', Object.create(changed))).toEqual([])
    expect(await session.changesOnFailure('deepseek', { version: '0.4.0-private', store: null })).toEqual([])
    await session.recordSuccess('codexDesktop', { version: '26.1201.1234.0' })
    expect(await session.changesOnFailure('codexDesktop', { version: '26.1201.1235.0' })).toEqual(['version'])
  })

  it('stores at most one current observation per supported tool even with overlapping writes', async () => {
    const session = createProblemBaseline(directory).activate(owner)
    const targets = Object.keys(installTargetCodes) as (keyof typeof installTargetCodes)[]
    const supported = targets.filter((key) => key !== 'opencode')
    const pending = supported.map((tool) => session.recordSuccess(tool, healthy))
    const captured = { version: '1.2.3', language: 'en' } as const
    const mutable = { ...captured, version: '1.2.3' }
    pending.push(session.recordSuccess('codex', mutable))
    mutable.version = '4.5.6'
    await Promise.all(pending)
    const reopened = createProblemBaseline(directory).activate(owner)
    for (const tool of supported) {
      expect(await reopened.changesOnFailure(tool, changed)).toEqual(tool === 'codex' ? ['version'] : allChanges)
    }
    expect(await reopened.changesOnFailure('codex', captured)).toEqual([])
    const [file] = await readdir(directory)
    const content = await readFile(path.join(directory, file), 'utf8')
    expect(Buffer.byteLength(content)).toBeLessThan(8192)
    expect(Object.keys(JSON.parse(content).tools).sort()).toEqual(supported.sort())
  })

  it('rejects unknown targets and arbitrary contents even on the success and reload paths', async () => {
    const session = createProblemBaseline(directory).activate(owner)
    for (const target of ['__proto__', 'toString', 'app', 'opencode', 'gemini', 'private/path']) {
      // The runtime boundary may receive ids from a different version of the app.
      await session.recordSuccess(target as 'codex', healthy)
      expect(await session.changesOnFailure(target as 'codex', changed)).toEqual([])
    }
    expect(await readdir(directory)).toEqual([])
    const raw = { version: '1.2.3-customer', location: '/Users/customer', endpoint: 'https://example.invalid/customer', store: false }
    await session.recordSuccess('claude', raw as ProblemBaselineFacts)
    const [file] = await readdir(directory)
    const target = path.join(directory, file)
    const content = await readFile(target, 'utf8')
    expect(content).not.toContain('customer')
    const saved = JSON.parse(content)
    expect(saved.tools).toEqual({ claude: { store: false } })
    await writeFile(target, JSON.stringify({ ...saved, tools: { claude: raw, opencode: healthy, private: raw } }))
    const reopened = createProblemBaseline(directory).activate(owner)
    expect(await reopened.changesOnFailure('claude', healthy)).toEqual(['store'])
    await reopened.recordSuccess('claudeDesktop', healthy)
    expect(JSON.parse(await readFile(target, 'utf8')).tools).toEqual({ claude: { store: false }, claudeDesktop: healthy })
  })

  it.each(['{', 'x'.repeat(8193)])('uses memory only when local records cannot be read (#%#)', async (broken) => {
    await createProblemBaseline(directory).activate(owner).recordSuccess('codex', healthy)
    const [file] = await readdir(directory)
    await writeFile(path.join(directory, file), broken)
    const warn = vi.fn()
    const session = createProblemBaseline(directory, warn).activate(owner)
    expect(await session.changesOnFailure('codex', changed)).toEqual([])
    await session.recordSuccess('codex', changed)
    expect(await session.changesOnFailure('codex', healthy)).toEqual(allChanges)
    expect(warn.mock.calls).toEqual([['baseline-read']])
    expect(await readFile(path.join(directory, file), 'utf8')).toBe(broken)
  })

  it('clears after an in-flight save and does not make a failure wait for that save', async () => {
    const baseline = createProblemBaseline(directory)
    const session = baseline.activate(owner)
    const write = localData.writeAtomicSafeUtf8File
    let signal!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => { signal = resolve })
    const blocked = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementationOnce(async (...args) => {
      signal()
      await blocked
      await write(...args)
    })
    const saving = session.recordSuccess('codex', healthy)
    await started
    const changes = await session.changesOnFailure('codex', changed)
    const clearing = baseline.clear()
    release()
    await Promise.all([saving, clearing])
    expect(changes).toEqual(allChanges)
    expect(await readdir(directory)).toEqual([])
  })
})
