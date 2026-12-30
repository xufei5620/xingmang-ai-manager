import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeTemporaryHomes, temporaryHome } from '../config-files.test-support'
import * as safeData from '../safe-local-data'
import { launchAccountChoice } from './launch-account-choice'

const account = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const

afterEach(() => {
  vi.restoreAllMocks()
  removeTemporaryHomes()
})

describe('remembered launch account', () => {
  it('never accepts an old unbound record or a copy from another site', async () => {
    const directory = fs.realpathSync(temporaryHome())
    const choice = launchAccountChoice(directory, account, 'codex')
    const other = launchAccountChoice(directory, { ...account, siteId: 'api' }, 'codex')
    await choice.remember('fixture', () => {})
    const [name] = fs.readdirSync(directory)
    const file = path.join(directory, name)
    await other.remember('fixture', () => {})
    const copy = fs.readdirSync(directory).find(entry => entry !== name)!
    fs.copyFileSync(file, path.join(directory, copy))
    expect(await other.isKept('fixture')).toBe(false)
    fs.writeFileSync(file, 'keep-v1 ' + path.basename(name, '.txt') + '\n')
    expect(await choice.isKept('fixture')).toBe(false)
  })

  it('does not reuse a revoked choice when clearing it fails', async () => {
    const directory = fs.realpathSync(temporaryHome())
    const choice = launchAccountChoice(directory, account, 'claude')
    await choice.remember('first', () => {})
    vi.spyOn(safeData, 'removeSafeDataFile').mockRejectedValueOnce(new Error('busy'))
    await choice.forget()
    const next = launchAccountChoice(directory, account, 'claude')
    expect(await next.isKept('first')).toBe(false)
    await next.remember('confirmed', () => {})
    expect(await next.isKept('confirmed')).toBe(true)
  })

  it('never stores the supplied identity or reuses an outdated choice with random inputs', async () => {
    const directory = fs.realpathSync(temporaryHome())
    const choice = launchAccountChoice(directory, account, 'grok')
    await fc.assert(fc.asyncProperty(fc.uuid(), async identity => {
      await choice.remember(identity, () => {})
      const [name] = fs.readdirSync(directory)
      expect(name + fs.readFileSync(path.join(directory, name), 'utf8')).not.toContain(identity)
      expect(await choice.isKept(identity)).toBe(true)
      expect(await choice.isKept(identity + '-changed')).toBe(false)
      expect(await choice.isKept(identity)).toBe(false)
    }), { numRuns: 8 })
  })
})
