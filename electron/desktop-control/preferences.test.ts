import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPreferenceStore, defaultPreferences, parsePreferences, serializePreferences } from './preferences'

const owner = { siteId: 'xm', userId: 7 }
let root = ''
let directory = ''
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-desktop-preferences-'))
  directory = path.join(root, 'desktop-control')
})
afterEach(async () => { await fs.promises.rm(root, { recursive: true, force: true }) })

describe('desktop control preferences', () => {
  it('counts as never opened whenever the file says anything it does not understand', () => {
    for (const text of [null, '', '{', 'null', '[]', '"on"', '{"enabled":true}', '{"version":2,"enabled":true}']) expect(parsePreferences(text), String(text)).toEqual(defaultPreferences)
    expect(parsePreferences('{"version":1,"enabled":"yes","openedBefore":1,"pauseOnInput":0}')).toEqual(defaultPreferences)
    const chosen = { enabled: true, pauseOnInput: false, openedBefore: true }
    expect(parsePreferences(serializePreferences(chosen))).toEqual(chosen)
  })

  it('keeps each account apart, and writes no file just for reading', async () => {
    const store = createPreferenceStore(directory)
    expect(await store.read(owner)).toEqual(defaultPreferences)
    expect(await store.update(owner, (current) => current)).toEqual(defaultPreferences)
    expect(fs.existsSync(directory)).toBe(false)
    await store.update(owner, (current) => ({ ...current, enabled: true }))
    expect(await store.read(owner)).toMatchObject({ enabled: true })
    for (const other of [{ siteId: 'api', userId: 7 }, { siteId: 'xm', userId: 8 }]) expect(await store.read(other)).toEqual(defaultPreferences)
  })

  it('applies one change after the other, also after one that failed', async () => {
    const store = createPreferenceStore(directory)
    const results = await Promise.allSettled([
      store.update(owner, (current) => ({ ...current, enabled: true })),
      store.update(owner, () => { throw new Error('no') }),
      store.update(owner, (current) => ({ ...current, openedBefore: true })),
    ])
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(await store.read(owner)).toEqual({ enabled: true, pauseOnInput: true, openedBefore: true })
  })

  it('takes no path from the account', async () => {
    const store = createPreferenceStore(directory)
    for (const bad of [{ siteId: '../x', userId: 7 }, { siteId: 'a/b', userId: 7 }, { siteId: '', userId: 7 }, { siteId: 'xm', userId: 0 }, { siteId: 'xm', userId: 1.5 }]) {
      await expect(store.read(bad), JSON.stringify(bad)).rejects.toThrow()
      await expect(store.update(bad, () => ({ ...defaultPreferences, enabled: true })), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(fs.readdirSync(root)).toEqual([])
  })
})
