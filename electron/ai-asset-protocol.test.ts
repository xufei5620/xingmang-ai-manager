import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { createActiveIdentityReader } from './active-identity'
import { createAiAssetProtocolHandler, type AiAssetProtocolOptions } from './ai-asset-protocol'
import { assetLargeImageThumbnailUrl, assetThumbnailUrl, assetThumbnailVersion } from './asset-thumbnail'

const assetId = 'a'.repeat(43)
const mediaUrl = `xingmang-asset://image/${assetId}`
const canvasVideoId = '0f3b7c52-9d4e-4a61-8b20-5c7e1d9a4f36'
const thumbnailUrl = assetThumbnailUrl(assetId, 'image')

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function fixture() {
  let userId: number | null = 7
  let revision = 1
  const calls: { kind: string; userId: number; assetId: string }[] = []
  const identities = createActiveIdentityReader({
    siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://xm.solov.cc',
  }, {
    getSessionState: () => ({ authenticated: userId !== null, account: userId === null ? null : { userId } }),
    getSessionRevision: () => revision,
  })
  const media = { bytes: Buffer.from('0123456789'), asset: { mimeType: 'image/png' } }
  const thumbnail = { bytes: Buffer.from('thumbnail'), mimeType: 'image/png' }
  // What a ranged video read pulled off disk: the store only reads the range the handler selected.
  const videoReads: number[] = []
  const options: AiAssetProtocolOptions = {
    identities,
    assets: {
      async readOwned(owner, id, kind) { calls.push({ kind, userId: owner, assetId: id }); return media },
      async readOwnedVideoRange(owner, id, select) {
        calls.push({ kind: 'video', userId: owner, assetId: id })
        const range = select(media.bytes.byteLength)
        const bytes = range ? media.bytes.subarray(range.start, range.end + 1) : Buffer.alloc(0)
        videoReads.push(bytes.byteLength)
        return { bytes, totalBytes: media.bytes.byteLength, asset: { mimeType: 'video/mp4' } }
      },
    },
    canvasVideos: {
      async readOwnedRange(owner, id, select) {
        calls.push({ kind: 'canvas-video', userId: owner, assetId: id })
        const range = select(media.bytes.byteLength)
        const bytes = range ? media.bytes.subarray(range.start, range.end + 1) : Buffer.alloc(0)
        videoReads.push(bytes.byteLength)
        return { bytes, totalBytes: media.bytes.byteLength, asset: { mimeType: 'video/mp4' } }
      },
    },
    thumbnails: { async resolve(owner, id, kind, size) { calls.push({ kind: `thumb:${kind}:${size}`, userId: owner, assetId: id }); return thumbnail } },
  }
  return {
    options, media, thumbnail, calls, videoReads, handler: createAiAssetProtocolHandler(options),
    changeUser(id: number | null) { userId = id; revision += 1 },
    beginAttempt() { revision += 1 },
    refresh() { /* Token refresh preserves the source's ownership revision. */ },
  }
}

async function assertEmpty(response: Response, status: number): Promise<void> {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(await response.text(), '')
}

describe('account-owned asset protocol', () => {
  for (const kind of ['image', 'video', 'audio']) {
    it(`reads ${kind} only for the captured account`, async () => {
      const example = fixture()
      const response = await example.handler(new Request(`xingmang-asset://${kind}/${assetId}`))
      assert.equal(response.status, 200)
      assert.equal(await response.text(), '0123456789')
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('content-length'), '10')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.deepEqual(example.calls, [{ kind, userId: 7, assetId }])
    })
  }

  it('serves thumbnails without a shared long-lived HTTP cache', async () => {
    const example = fixture()
    const response = await example.handler(new Request(thumbnailUrl))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.equal(await response.text(), 'thumbnail')
    assert.deepEqual(example.calls, [{ kind: 'thumb:image:tile', userId: 7, assetId }])
  })

  it('asks for the larger still image the chat shows under its own kind', async () => {
    const example = fixture()
    const response = await example.handler(new Request(assetLargeImageThumbnailUrl(assetId)))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(await response.text(), 'thumbnail')
    assert.deepEqual(example.calls, [{ kind: 'thumb:image:large', userId: 7, assetId }])
  })

  it('versions URLs to avoid reusing previously cacheable v1 responses', async () => {
    const example = fixture()
    assert.equal(assetThumbnailVersion, 'v2')
    assert.ok(thumbnailUrl.includes('/v2/'))
    await assertEmpty(await example.handler(new Request(`xingmang-asset://thumb/v1/image/${assetId}`)), 404)
    assert.equal(example.calls.length, 0)
  })

  for (const url of [mediaUrl, thumbnailUrl]) {
    it(`checks ownership for HEAD without returning bytes: ${url}`, async () => {
      const example = fixture()
      const response = await example.handler(new Request(url, { method: 'HEAD', headers: { Range: 'bytes=1-3' } }))
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('content-length'), url === mediaUrl ? '10' : '9')
      assert.equal(response.headers.get('content-range'), null)
      assert.equal(await response.text(), '')
      assert.equal(example.calls.length, 1)
    })

    it(`does not call a store while signed out: ${url}`, async () => {
      const example = fixture()
      example.changeUser(null)
      await assertEmpty(await example.handler(new Request(url)), 401)
      assert.equal(example.calls.length, 0)
    })

    it(`does not begin a read for an aborted request: ${url}`, async () => {
      const example = fixture()
      const controller = new AbortController()
      controller.abort()
      await assertEmpty(await example.handler(new Request(url, { signal: controller.signal })), 404)
      assert.equal(example.calls.length, 0)
    })
  }

  for (const [range, body, contentRange] of [
    ['bytes=2-5', '2345', 'bytes 2-5/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes=8-', '89', 'bytes 8-9/10'],
  ]) {
    it(`preserves single range responses: ${range}`, async () => {
      const response = await fixture().handler(new Request(mediaUrl, { headers: { Range: range } }))
      assert.equal(response.status, 206)
      assert.equal(response.headers.get('content-range'), contentRange)
      assert.equal(response.headers.get('content-length'), String(body.length))
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(await response.text(), body)
    })
  }

  const videoUrl = `xingmang-asset://video/${assetId}`
  for (const [range, body, contentRange] of [
    ['bytes=2-5', '2345', 'bytes 2-5/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes=8-', '89', 'bytes 8-9/10'],
  ]) {
    it(`reads only the requested part of a video: ${range}`, async () => {
      const example = fixture()
      const response = await example.handler(new Request(videoUrl, { headers: { Range: range } }))
      assert.equal(response.status, 206)
      assert.equal(response.headers.get('content-range'), contentRange)
      assert.equal(response.headers.get('content-type'), 'video/mp4')
      assert.equal(await response.text(), body)
      assert.deepEqual(example.videoReads, [body.length])
    })
  }

  // Electron's player does not ask for the next piece after a short 206, so a
  // capped open-ended range stopped playback partway (Mac acceptance B1).
  for (const start of [0, 100, 9 * 1024 * 1024]) {
    it(`serves an open-ended range of a large video through the end of the file: bytes=${start}-`, async () => {
      const example = fixture()
      const total = 21 * 1024 * 1024
      example.media.bytes = Buffer.alloc(total, 7)
      example.media.bytes[total - 1] = 9
      const response = await example.handler(new Request(videoUrl, { headers: { Range: `bytes=${start}-` } }))
      assert.equal(response.status, 206)
      assert.equal(response.headers.get('content-range'), `bytes ${start}-${total - 1}/${total}`)
      assert.equal(response.headers.get('content-length'), String(total - start))
      const body = Buffer.from(await response.arrayBuffer())
      assert.equal(body.byteLength, total - start)
      assert.equal(body[body.byteLength - 1], 9)
      // Still only the requested part comes off disk, never the bytes before it.
      assert.deepEqual(example.videoReads, [total - start])
    })
  }

  it('serves a whole video without a Range header and reads nothing for HEAD', async () => {
    const example = fixture()
    const whole = await example.handler(new Request(videoUrl))
    assert.equal(whole.status, 200)
    assert.equal(whole.headers.get('content-range'), null)
    assert.equal(await whole.text(), '0123456789')
    const head = await example.handler(new Request(videoUrl, { method: 'HEAD', headers: { Range: 'bytes=1-3' } }))
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), '10')
    assert.equal(await head.text(), '')
    assert.deepEqual(example.videoReads, [10, 0])
  })

  it('rejects a video range the file cannot satisfy without reading video bytes', async () => {
    const example = fixture()
    const response = await example.handler(new Request(videoUrl, { headers: { Range: 'bytes=100-' } }))
    assert.equal(response.headers.get('content-range'), 'bytes */10')
    await assertEmpty(response, 416)
    assert.deepEqual(example.videoReads, [0])
  })

  for (const transition of ['different-user', 'logout', 'abort'] as const) {
    it(`does not publish a stale video range after ${transition}`, async () => {
      const example = fixture()
      const gate = deferred<void>()
      const read = example.options.assets.readOwnedVideoRange
      example.options.assets.readOwnedVideoRange = async (...args) => { await gate.promise; return read(...args) }
      const controller = new AbortController()
      const response = example.handler(new Request(videoUrl, { headers: { Range: 'bytes=0-3' }, signal: controller.signal }))
      if (transition === 'different-user') example.changeUser(8)
      if (transition === 'logout') example.changeUser(null)
      if (transition === 'abort') controller.abort()
      gate.resolve()
      await assertEmpty(await response, 404)
    })
  }

  it('reads a canvas video by its own kind of number and only the part asked for', async () => {
    const example = fixture()
    const response = await example.handler(new Request(`xingmang-asset://canvas-video/${canvasVideoId}`, { headers: { Range: 'bytes=2-5' } }))
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-type'), 'video/mp4')
    assert.equal(await response.text(), '2345')
    assert.deepEqual(example.calls, [{ kind: 'canvas-video', userId: 7, assetId: canvasVideoId }])
    assert.deepEqual(example.videoReads, [4])
  })

  for (const range of ['bytes=100-', 'bytes=1-0', 'bytes=0-1,4-5']) {
    it(`rejects an invalid range without asset bytes: ${range}`, async () => {
      const response = await fixture().handler(new Request(mediaUrl, { headers: { Range: range } }))
      assert.equal(response.headers.get('content-range'), 'bytes */10')
      await assertEmpty(response, 416)
    })
  }

  for (const url of [
    `https://image/${assetId}`, `xingmang-asset://unknown/${assetId}`,
    `xingmang-asset://image:81/${assetId}`, `${mediaUrl}?x=1`, `${mediaUrl}#x`,
    'xingmang-asset://image/%ZZ', `xingmang-asset://image/${'a'.repeat(42)}`,
    `${mediaUrl}/extra`, `xingmang-asset://thumb/v2/audio/${assetId}`,
    `xingmang-asset://canvas-video/${assetId}`, `xingmang-asset://video/${canvasVideoId}`, `xingmang-asset://canvas-video/${canvasVideoId.toUpperCase()}`,
    `xingmang-asset://canvas-video/${canvasVideoId}/extra`, `xingmang-asset://canvas-video/..%2F${canvasVideoId}`, `xingmang-asset://canvas-video/`,
    `xingmang-asset://thumb/v2/image/${assetId}/extra`, `xingmang-asset://thumb/v2/video-large/${assetId}`,
    `xingmang-asset://thumb/v2/constructor/${assetId}`, `xingmang-asset://thumb/v1/image-large/${assetId}`,
  ]) {
    it(`rejects unsupported URL shapes before reading storage: ${url}`, async () => {
      const example = fixture()
      await assertEmpty(await example.handler(new Request(url)), 404)
      assert.equal(example.calls.length, 0)
    })
  }

  it('rejects unsupported methods before reading storage', async () => {
    const example = fixture()
    const response = await example.handler(new Request(mediaUrl, { method: 'POST' }))
    await assertEmpty(response, 405)
    assert.equal(response.headers.get('allow'), 'GET, HEAD')
    assert.equal(example.calls.length, 0)
  })

  for (const target of ['media', 'thumbnail'] as const) {
    for (const transition of ['different-user', 'logout', 'same-user-relogin', 'pending-attempt', 'abort'] as const) {
      it(`does not publish a stale ${target} after ${transition}`, async () => {
        const example = fixture()
        const gate = deferred<void>()
        example.options.assets.readOwned = async () => { await gate.promise; return example.media }
        example.options.thumbnails.resolve = async () => { await gate.promise; return example.thumbnail }
        const controller = new AbortController()
        const response = example.handler(new Request(target === 'media' ? mediaUrl : thumbnailUrl, { signal: controller.signal }))
        if (transition === 'different-user') example.changeUser(8)
        if (transition === 'logout') example.changeUser(null)
        if (transition === 'same-user-relogin') { example.changeUser(null); example.changeUser(7) }
        if (transition === 'pending-attempt') example.beginAttempt()
        if (transition === 'abort') controller.abort()
        gate.resolve()
        await assertEmpty(await response, 404)
      })
    }

    it(`allows a ${target} read through a stable ownership refresh`, async () => {
      const example = fixture()
      const gate = deferred<void>()
      example.options.assets.readOwned = async () => { await gate.promise; return example.media }
      example.options.thumbnails.resolve = async () => { await gate.promise; return example.thumbnail }
      const response = example.handler(new Request(target === 'media' ? mediaUrl : thumbnailUrl))
      example.refresh()
      gate.resolve()
      assert.equal((await response).status, 200)
    })

    it(`does not expose ${target} storage error text`, async () => {
      const example = fixture()
      const fail = async () => { throw new Error('private-path-and-account-detail') }
      example.options.assets.readOwned = fail
      example.options.thumbnails.resolve = fail
      await assertEmpty(await example.handler(new Request(target === 'media' ? mediaUrl : thumbnailUrl)), 404)
    })
  }

  it('returns an empty response when a thumbnail cannot be derived', async () => {
    const example = fixture()
    example.options.thumbnails.resolve = async () => null
    await assertEmpty(await example.handler(new Request(thumbnailUrl)), 404)
  })

  it('fails closed when identity metadata is invalid', async () => {
    const example = fixture()
    example.changeUser(Number.MAX_SAFE_INTEGER + 1)
    await assertEmpty(await example.handler(new Request(mediaUrl)), 404)
    assert.equal(example.calls.length, 0)
  })
})
