import { afterEach, describe, expect, it } from 'vitest'
import { removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { canvasServiceFixture, dataOf, draw, lastTurn, relayAnswer } from './canvas-service.test-support'

afterEach(removeCanvasFixtures)

describe('canvas picture sender', () => {
  it('leaves the charge unconfirmed when the only inline PNG ends before IEND', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const short = (await solidPng(12, 12)).subarray(0, -12)
    fixture.relay.mockResolvedValueOnce(relayAnswer({ data: [{ b64_json: short.toString('base64') }] }))
    dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    const [output] = lastTurn(events).outputs
    expect(output.status).toBe('unconfirmed')
    expect(output.assetId).toBeUndefined()
    expect(dataOf(await service.listAssets({ limit: 10 })).assets).toEqual([])
    expect(await service.generateImages(draw({ retryOutputId: output.outputId }))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(fixture.relay).toHaveBeenCalledOnce()
    expect(fixture.download).not.toHaveBeenCalled()
  })

  it('still downloads the next picture after malformed inline data and keeps the first good picture first', async () => {
    const fixture = await canvasServiceFixture()
    const { service, host, events } = fixture.open()
    const url = 'https://files.example.test/last'
    fixture.relay.mockResolvedValueOnce(relayAnswer({ data: [
      { b64_json: (await solidPng(8, 8)).toString('base64') },
      { b64_json: 'broken!' },
      { url },
    ] }))
    dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    expect(fixture.download.mock.calls.flat()).toEqual([url])
    const { assets } = dataOf(await service.listAssets({ limit: 10 }))
    expect(assets.map(({ width }) => width).sort((a, b) => a - b)).toEqual([8, 9])
    expect(lastTurn(events).outputs).toMatchObject([{ status: 'done', assetId: assets.find(({ width }) => width === 8)!.assetId }])
    expect(fixture.relay).toHaveBeenCalledOnce()
  })

  it('retains only failed links for recovery and skips truncated or mismatched inline pictures', async () => {
    const fixture = await canvasServiceFixture({ siteId: 'solov-api' })
    const { service, host, events } = fixture.open()
    const url = 'https://files.example.test/recover'
    const png = (await solidPng(10, 10)).toString('base64')
    // The VP8X header gives a readable 12×12 size, but RIFF promises another 18 bytes.
    const shortWebp = Buffer.from('524946462800000057454250565038580a000000000000000b00000b0000', 'hex')
    fixture.relay.mockResolvedValueOnce(relayAnswer({ data: [
      { url: `data:image/webp;base64,${shortWebp.toString('base64')}` },
      { url: `data:image/jpeg;base64,${png}` },
      { url },
      { url: `data:image/png;base64,${png}` },
    ] }))
    fixture.download.mockRejectedValueOnce(new Error('offline'))
    const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(draw()))
    await fixture.idle(host)
    const assets = async () => dataOf(await service.listAssets({ limit: 10 })).assets
    expect(lastTurn(events).outputs).toMatchObject([{ status: 'unsaved' }])
    const saved = await assets()
    expect(saved).toMatchObject([{ width: 10 }])
    expect(dataOf(await service.checkOutput({ turnId, outputId })).outputs).toMatchObject([{ status: 'done', assetId: saved[0].assetId }])
    expect((await assets()).map(({ width }) => width).sort((a, b) => a - b)).toEqual([9, 10])
    expect(fixture.download.mock.calls.flat()).toEqual([url, url])
    expect(fixture.relay).toHaveBeenCalledOnce()
  })
})
