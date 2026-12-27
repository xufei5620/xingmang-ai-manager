import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findStashedResults, publishGenerationResult, stashGenerationResult } from './generation-results'
import type { RecoverySession } from './recovery-account'
import { readRecoveryFile } from './recovery-files'

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const folders: string[] = []

function fixture() {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-publication-'))
  folders.push(directory)
  const session: RecoverySession = {
    owner: { siteId: 'solov', userId: '7' }, userData: path.join(directory, 'app'), inbox: path.join(directory, 'inbox'),
    oldRoot: path.join(directory, 'old'), media: {}, revision: 1,
    isClassic: () => false, assertCurrent() {}, locked: work => work(),
  }
  const root = { directory, rootId: randomUUID(), generation: 1 }
  const key = { projectId: randomUUID(), requestId: randomUUID() }
  const stash = () => stashGenerationResult(root, key, image, session.assertCurrent)
  const resume = () => findStashedResults(session, root, key, [])
  return { session, root, key, stash, resume }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const folder of folders.splice(0)) fs.rmSync(folder, { force: true, recursive: true })
})

describe('interrupted result publication', () => {
  it.each(['stash', 'assets', 'objects'])('preserves both names when interrupted %s content does not match', async stage => {
    const { session, root, key, stash, resume } = fixture()
    const prior = stage === 'stash' ? null : await stash()
    const unlink = fs.unlinkSync
    let remnant = ''
    const fault = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (String(file).includes(path.sep + stage + path.sep)) {
        remnant = String(file)
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      }
      unlink(file)
    })
    await expect(prior ? publishGenerationResult(session, root, key, prior) : stash()).rejects.toThrow('interrupted')
    fault.mockRestore()
    const dir = path.dirname(remnant)
    const target = path.join(dir, fs.readdirSync(dir).find(name => name !== path.basename(remnant))!)
    const altered = fs.readFileSync(target)
    altered[0] ^= 0x51
    fs.writeFileSync(target, altered)
    if (prior) await expect(publishGenerationResult(session, root, key, prior)).rejects.toThrow()
    else expect(await resume()).toEqual([])
    expect(fs.lstatSync(target).nlink).toBe(2)
    expect(fs.readFileSync(remnant)).toEqual(altered)
  })

  it.each(['stash', 'assets', 'objects'])('retries a busy temporary name in %s without losing the image', async stage => {
    const { session, root, key, stash } = fixture()
    const unlink = fs.unlinkSync
    let failures = 0
    vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (String(file).includes(path.sep + stage + path.sep) && !failures) {
        failures++
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      unlink(file)
    })
    const asset = await publishGenerationResult(session, root, key, await stash())
    expect(failures).toBe(1)
    expect(await readRecoveryFile(path.join(root.directory, asset.relativePath), image.length)).toEqual(image)
  })

  it.each(['stash', 'assets', 'objects'])('finishes an interrupted %s commit only on the owning operation', async stage => {
    const { session, root, key, stash, resume } = fixture()
    const prior = stage === 'stash' ? null : await stash()
    const unlink = fs.unlinkSync
    let remnant = ''
    const fault = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (String(file).includes(path.sep + stage + path.sep)) {
        remnant = String(file)
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      }
      unlink(file)
    })
    await expect(prior ? publishGenerationResult(session, root, key, prior) : stash()).rejects.toThrow('interrupted')
    fault.mockRestore()
    const dir = path.dirname(remnant)
    const target = path.join(dir, fs.readdirSync(dir).find(name => name !== path.basename(remnant))!)
    expect(fs.lstatSync(target).nlink).toBe(2)
    await expect(readRecoveryFile(target, 65536)).rejects.toThrow()
    const saved = prior ?? (await resume())[0]
    expect(saved).toBeDefined()
    const result = await publishGenerationResult(session, root, key, saved)
    expect(await publishGenerationResult(session, root, key, saved)).toEqual(result)
    expect(fs.existsSync(remnant)).toBe(false)
    expect(fs.lstatSync(target).nlink).toBe(1)
    expect(await readRecoveryFile(path.join(root.directory, result.relativePath), image.length)).toEqual(image)
  })

  it.each(['elsewhere', 'wrong-name', 'third-link'])('keeps %s quarantined without deleting anything', async problem => {
    const { root, stash, resume } = fixture()
    const asset = await stash()
    const file = path.join(root.directory, asset.relativePath)
    const part = path.join(path.dirname(file), asset.objectId + '.part')
    const extra = problem === 'wrong-name' ? path.join(path.dirname(file), randomUUID() + '.part') : path.join(root.directory, 'other')
    fs.linkSync(file, extra)
    if (problem === 'third-link') fs.linkSync(file, part)
    expect(await resume()).toEqual([])
    expect(fs.lstatSync(extra).nlink).toBe(problem === 'third-link' ? 3 : 2)
    await expect(readRecoveryFile(file, image.length)).rejects.toThrow()
  })
})
