import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActiveIdentityReader } from '../active-identity'
import { buildCanvasVideoUrl, createAiAssetProtocolHandler } from '../ai-asset-protocol'
import { publishGenerationResult, stashGenerationResult } from '../generation-results'
import { canvasFixture, plainVideo, removeCanvasFixtures } from './canvas-fixture.test-support'
import { createCanvasLibrary } from './canvas-library'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

/** The real address, the real checks and a real file. Only signing in is made up. */
async function playbackFixture(film = plainVideo()) {
  const f = await canvasFixture()
  const library = createCanvasLibrary({ now: f.now })
  const signedIn = { value: true }
  const identities = createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://xm.solov.cc' }, {
    getSessionState: () => ({ authenticated: signedIn.value, account: signedIn.value ? { userId: f.state.userId } : null }),
    getSessionRevision: () => f.state.revision,
  })
  const unused = vi.fn(async () => { throw new Error('not for the canvas') })
  const handler = createAiAssetProtocolHandler({
    identities, assets: { readOwned: unused, readOwnedVideoRange: unused }, thumbnails: { resolve: unused },
    canvasVideos: { readOwnedRange: async (userId, assetId, select) => library.readVideoRange(f.openFolder(userId), assetId, select) },
  })
  const folder = f.folder()
  const key = { projectId: randomUUID(), requestId: randomUUID() }
  const { objectId, relativePath } = await folder.change(async (root) => publishGenerationResult(
    { owner: folder.owner, userData: folder.userData, assertCurrent: folder.assertCurrent }, root, key, await stashGenerationResult(root, key, film, folder.assertCurrent),
  ))
  const mediaUrl = buildCanvasVideoUrl(objectId)
  const ask = (range?: string, url = mediaUrl) => handler(new Request(url, range ? { headers: { Range: range } } : {}))
  return { ...f, film, file: path.join(f.account(), relativePath), assetId: objectId, mediaUrl, handler, ask, signedIn, unused }
}

async function body(response: Response): Promise<Buffer> {
  return Buffer.from(await response.arrayBuffer())
}

async function expectNothing(response: Response, status = 404): Promise<void> {
  expect(response.status).toBe(status)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.text()).toBe('')
}

describe('canvas video playback', () => {
  it('plays from any point to the very end of the file, and lets a frame be taken', async () => {
    const f = await playbackFixture(plainVideo(1280, 720, 5_000, 9 * 1024 * 1024))
    const { length } = f.film
    expect(f.mediaUrl).toBe(`xingmang-asset://canvas-video/${f.assetId}`)
    for (const start of [0, 100, length - 1]) {
      const response = await f.ask(`bytes=${start}-`)
      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe(`bytes ${start}-${length - 1}/${length}`)
      expect((await body(response)).equals(f.film.subarray(start))).toBe(true)
    }
    const part = await f.ask('bytes=4-11')
    expect((await body(part)).toString()).toBe('ftypisom')
    expect(Object.fromEntries(part.headers)).toMatchObject({
      'access-control-allow-origin': '*', 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'content-length': '8', 'content-type': 'video/mp4', 'x-content-type-options': 'nosniff',
    })
    const whole = await f.ask()
    expect(whole.status).toBe(200)
    expect((await body(whole)).equals(f.film)).toBe(true)
    expect(f.unused).not.toHaveBeenCalled()
  })

  it('reads no more of the file than the part asked for', async () => {
    const f = await playbackFixture(plainVideo(1280, 720, 5_000, 9 * 1024 * 1024))
    const open = fs.promises.open.bind(fs.promises)
    let read = 0
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...parameters) => {
      const handle = await open(...parameters)
      const original = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => ReturnType<typeof handle.read>
      if (parameters[0] === f.file) vi.spyOn(handle, 'read').mockImplementation(((buffer: Buffer, offset: number, length: number, position: number) => {
        read += length
        return original(buffer, offset, length, position)
      }) as unknown as typeof handle.read)
      return handle
    })
    await body(await f.ask('bytes=5000000-5000999'))
    expect(read).toBeLessThan(1_100)
    read = 0
    const head = await f.handler(new Request(f.mediaUrl, { method: 'HEAD' }))
    expect(head.headers.get('content-length')).toBe(String(f.film.length))
    await expectNothing(await f.ask('bytes=99999999-'), 416)
    expect(read).toBeLessThan(100)
  })

  it('gives nothing to someone else, to nobody and to the same person before signing in again is done', async () => {
    const f = await playbackFixture()
    f.signedIn.value = false
    await expectNothing(await f.ask(), 401)
    f.signedIn.value = true
    await f.switchAccount(8)
    await expectNothing(await f.ask())
    await f.switchAccount(7)
    expect((await f.ask()).status).toBe(200)
    // The number of a picture, or one that was never there.
    await expectNothing(await f.ask(undefined, `xingmang-asset://canvas-video/${randomUUID()}`))
  })

  it('gives nothing when the account changes while it is reading', async () => {
    const f = await playbackFixture()
    const open = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...parameters) => {
      if (parameters[0] === f.file) f.state.revision += 1
      return open(...parameters)
    })
    await expectNothing(await f.ask('bytes=0-10'))
  })

  it('gives nothing when the file is no longer the one that was stored', async () => {
    const f = await playbackFixture()
    const aside = path.join(f.base, 'aside.mp4')
    const outside = path.join(f.base, 'private.txt')
    fs.renameSync(f.file, aside)
    await expectNothing(await f.ask())
    // The right size, and no MP4.
    fs.writeFileSync(outside, Buffer.alloc(f.film.length, 65))
    fs.copyFileSync(outside, f.file)
    await expectNothing(await f.ask())
    fs.rmSync(f.file)
    // A second name for a file that lies elsewhere.
    fs.linkSync(aside, f.file)
    await expectNothing(await f.ask())
    fs.rmSync(f.file)
    // Another size than the one on record.
    fs.writeFileSync(f.file, Buffer.concat([f.film, Buffer.from('x')]))
    await expectNothing(await f.ask())
    fs.rmSync(f.file)
    fs.renameSync(aside, f.file)
    expect((await f.ask()).status).toBe(200)
    // The folder it lies in now leads somewhere else.
    const folder = path.dirname(f.file)
    const moved = path.join(f.base, 'moved')
    fs.renameSync(folder, moved)
    fs.symlinkSync(moved, folder, process.platform === 'win32' ? 'junction' : 'dir')
    await expectNothing(await f.ask())
  })
})
