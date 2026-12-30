import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseAccountUsagePage, type NewApiAccountUsagePage, type NewApiAccountUsageQuery } from '../new-api-client'
import { removeCanvasFixtures } from './canvas-fixture.test-support'
import { canvasServiceFixture, dataOf, draw, hold, lastTurn } from './canvas-service.test-support'
import { appendTurn, maximumTurns, type StoredTurns } from './canvas-turns'

afterEach(async () => {
  vi.restoreAllMocks()
  await removeCanvasFixtures()
})

const requestId = 'image-receipt-1'

function page(...charges: number[]): NewApiAccountUsagePage {
  return parseAccountUsagePage({
    page: 1, page_size: 100, total: charges.length,
    items: charges.map((amount, index) => ({
      id: index + 1, type: amount < 0 ? 6 : 2, quota: Math.abs(amount), model_name: 'gpt-image-2',
      request_id: requestId, other: { billing_source: 'wallet' },
    })),
  })
}

async function missingPicture(options: { board?: boolean; noId?: boolean; historical?: boolean } = {}) {
  const getUsage = vi.fn(async (_query?: NewApiAccountUsageQuery) => page(25))
  const getBalance = vi.fn(async () => ({
    quota: 30, usedQuota: 20, quotaPerUnit: 500_000, usdExchangeRate: 7, displayAmount: 0, quotaDisplayType: 'USD',
  }))
  const f = await canvasServiceFixture({ pictureBilling: { getUsage, getBalance }, siteId: options.historical ? 'solov-api' : 'solov' })
  const { service, host, desk, events } = f.open()
  const projectId = options.board ? dataOf(await service.createProject({})).projectId : undefined
  // The gateway answered but the connection broke before we could read the picture.
  f.relay.mockResolvedValueOnce(new Response('{', { headers: options.noId ? {} : { 'x-oneapi-request-id': requestId } }))
  const { turnId, outputs: [{ outputId }] } = dataOf(await service.generateImages(draw({ projectId })))
  await f.idle(host)
  expect(lastTurn(events).outputs[0].status).toBe('unconfirmed')
  expect(getUsage).not.toHaveBeenCalled()
  const check = async () => dataOf(await service.checkOutput({ turnId, outputId, projectId })).outputs[0]
  const deskId = projectId ?? await desk.standaloneProject(f.state.userId)
  const request = async () => (await desk.list(7, deskId)).requests.find((row) => row.requestId === outputId)!
  return { f, getUsage, getBalance, check, request, service, turnId, outputId, projectId, desk }
}

describe('checking a lost picture against the account', () => {
  it.each([false, true])('remembers a charge after reopening and still asks before a paid retry (board: %s)', async (board) => {
    const { f, getUsage, check, request, service, outputId, projectId } = await missingPicture({ board })
    getUsage.mockResolvedValue(page(25, 25, -10))
    const expected = { status: 'failed', charge: 'charged', customerMessage: expect.stringContaining('图找不回来') }
    expect(await check()).toMatchObject(expected)
    expect(getUsage).toHaveBeenCalledExactlyOnceWith({ requestId, page: 1, pageSize: 100, recordsOnly: true, requireCompleteRequest: true })
    expect(await request()).toMatchObject({ settlement: { debitQuota: 50, refundQuota: 10 }, chargeSource: 'balance' })
    const place = board ? 'board' : 'image'
    expect(dataOf(await f.open().service.listTurns({ place, projectId }))[0].outputs[0]).toMatchObject(expected)
    expect(await service.generateImages(draw({ projectId, retryOutputId: outputId }))).toMatchObject({ ok: false, error: { code: 'PREVIOUS_UNRESOLVED' } })
    expect(getUsage).toHaveBeenCalledOnce()
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it('keeps a first zero provisional and never turns an empty page or a late debit into a free picture', async () => {
    const { f, getUsage, check, request } = await missingPicture()
    getUsage.mockResolvedValueOnce(page()).mockResolvedValueOnce(page(0)).mockResolvedValueOnce(page(0, 12))
    expect(await check()).toMatchObject({ status: 'unconfirmed', customerMessage: expect.stringContaining('用量明细') })
    f.state.time += 60_000
    expect((await check()).status).toBe('unconfirmed')
    expect((await request()).settlement).toBeNull()
    f.state.time += 60_000
    expect(await check()).toMatchObject({ status: 'failed', charge: 'charged' })
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it.each([
    { charges: [0], charge: 'not-charged', phase: 'failed_confirmed_zero' },
    { charges: [7, -7], charge: 'refunded', phase: 'failed_refunded_zero' },
  ])('separates $charge from a missing bill and makes room at the history limit', async ({ charges, charge, phase }) => {
    const { f, getUsage, check, request } = await missingPicture()
    getUsage.mockResolvedValue(page(...charges))
    if (charge === 'not-charged') {
      expect((await check()).status).toBe('unconfirmed')
      expect((await check()).status).toBe('unconfirmed')
      expect(getUsage).toHaveBeenCalledOnce()
      f.state.time += 60_000
    }
    expect(await check()).toMatchObject({ status: 'failed', charge, customerMessage: expect.stringContaining('没找到图') })
    expect((await request()).phase).toBe(phase)
    const file = path.join(f.account(), 'projects', 'v1', 'turns-image.json')
    const { turns: [turn] }: StoredTurns = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(turn.outputs[0].settled).toBe(true)
    const unresolved = { ...turn, outputs: [{ ...turn.outputs[0], settled: false, ending: null }] }
    const full = Array.from({ length: maximumTurns }, () => ({ ...unresolved, turnId: randomUUID() }))
    expect(appendTurn(full, unresolved)).toBeNull()
    expect(appendTurn([turn, ...full.slice(1)], unresolved)).toHaveLength(maximumTurns)
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it.each([{ noId: true }, { historical: true }])('does not query another site or use a local id for %j', async (options) => {
    const { check, request, getUsage, f } = await missingPicture(options)
    expect(await check()).toMatchObject({ status: 'unconfirmed', customerMessage: expect.stringContaining('用量明细') })
    expect((await request()).settlement).toBeNull()
    expect(getUsage).not.toHaveBeenCalled()
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it('joins concurrent clicks and discards a receipt after a newer revision', async () => {
    const { check, request, getUsage, f, desk } = await missingPicture()
    const waiting = hold<NewApiAccountUsagePage>()
    getUsage.mockReturnValue(waiting.promise)
    const checks = Promise.all([check(), check()])
    await f.stored(async () => expect(getUsage).toHaveBeenCalled())
    const prior = await request()
    await desk.noteRecheck(7, prior, null)
    waiting.release(page(10))
    expect((await checks).every((row) => row.status === 'unconfirmed')).toBe(true)
    expect(getUsage).toHaveBeenCalledOnce()
    expect((await request()).settlement).toBeNull()
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it('does not look up the exchange rate or publish the old bill after changing accounts', async () => {
    const { check, request, getUsage, getBalance, f } = await missingPicture()
    const waiting = hold<NewApiAccountUsagePage>()
    getUsage.mockReturnValueOnce(waiting.promise)
    const checked = check()
    await f.stored(async () => expect(getUsage).toHaveBeenCalledOnce())
    await f.switchAccount(8)
    waiting.release(page(25))
    await expect(checked).rejects.toThrow('账号正在切换')
    expect(getBalance).not.toHaveBeenCalled()
    await f.switchAccount(7)
    expect((await request()).settlement).toBeNull()
    expect(f.relay).toHaveBeenCalledOnce()
  })

  it('leaves inconsistent, unrelated or incomplete bills open', async () => {
    const { check, request, getUsage, getBalance, f } = await missingPicture()
    const valid = page(30)
    const [row] = valid.records
    for (const result of [
      page(-30), page(30, -40), page(Number.MAX_SAFE_INTEGER, 10),
      { ...valid, total: 101 },
      { ...valid, records: [{ ...row, type: 5 }] },
      { ...valid, records: [{ ...row, modelName: 'another-model' }] },
      { ...valid, records: [{ ...row, requestId: 'another-image' }] },
    ]) {
      getUsage.mockResolvedValueOnce(result)
      expect((await check()).status).toBe('unconfirmed')
      f.state.time += 60_000
    }
    expect(getBalance).not.toHaveBeenCalled()
    getBalance.mockRejectedValueOnce(new Error('offline'))
    expect((await check()).status).toBe('unconfirmed')
    expect((await request()).settlement).toBeNull()
    expect(f.relay).toHaveBeenCalledOnce()
  })
})
