import { describe, expect, it, vi } from 'vitest'
import { desktopBucketTicketServiceUrls } from '../../../../electron/desktop-bucket-ticket'
import { InstallAccountGateError } from '../../../../electron/install-account-gate'
import { createOrcaInstallAccess, type OrcaToolIdentity } from './access'

function fixture() {
  let identity: OrcaToolIdentity | null = { siteId: 'solov', userId: 8, revision: 1 }
  const readBalance = vi.fn(async () => ({ quota: 5, quotaPerUnit: 1 }))
  const fetchTicket = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    urls: { file: 'https://test.invalid/file?mock=1' },
  }))
  const access = createOrcaInstallAccess({
    identity: () => identity,
    readBalance,
    supportsSubscriptions: () => false,
    readSubscription: async () => { throw new Error('not supported') },
    authorize: (call) => call({}),
    fetch: fetchTicket,
  })
  return { access, switchTo: (next: OrcaToolIdentity | null) => { identity = next }, readBalance, fetchTicket }
}

describe('Orca tool entitlement and ticket binding', () => {
  it('never grants access on a missing session, empty wallet or unknown balance', async () => {
    const f = fixture()
    f.readBalance.mockRejectedValueOnce(new Error('offline'))
    await expect(f.access.assertCanInstall()).rejects.toThrow('无法确认')
    f.readBalance.mockResolvedValue({ quota: 0, quotaPerUnit: 1 })
    await expect(f.access.assertCanInstall()).rejects.toBeInstanceOf(InstallAccountGateError)
    f.switchTo(null)
    await expect(f.access.assertCanInstall()).rejects.toBeInstanceOf(InstallAccountGateError)
    await expect(f.access.signer.signedUrlFor('file', { renew: false })).rejects.toThrow()
    expect(f.fetchTicket).not.toHaveBeenCalled()
  })

  it('rechecks both balance and ticket after a site, account or session revision change', async () => {
    const f = fixture()
    for (const identity of [
      { siteId: 'solov', userId: 8, revision: 1 },
      { siteId: 'solov-api', userId: 8, revision: 2 },
      { siteId: 'solov-api', userId: 9, revision: 3 },
      { siteId: 'solov-api', userId: 9, revision: 4 },
    ] as const) {
      f.switchTo(identity)
      await f.access.assertCanInstall()
      await f.access.signer.signedUrlFor('file', { renew: false })
      await f.access.signer.signedUrlFor('file', { renew: false })
    }
    expect(f.readBalance).toHaveBeenCalledTimes(4)
    const { xm, api } = desktopBucketTicketServiceUrls
    expect(f.fetchTicket.mock.calls.map(([url]) => url)).toEqual([xm, api, api, api])
  })

  it('rejects an earlier session changing mid-request even when the numeric user id matches', async () => {
    const f = fixture()
    f.readBalance.mockImplementationOnce(async () => {
      f.switchTo({ siteId: 'solov-api', userId: 8, revision: 2 })
      return { quota: 1, quotaPerUnit: 1 }
    })
    await expect(f.access.assertCanInstall()).rejects.toThrow()
    f.fetchTicket.mockImplementationOnce(async () => {
      f.switchTo({ siteId: 'solov', userId: 8, revision: 3 })
      return Response.json({ expiresAt: new Date(Date.now() + 3600_000).toISOString(), urls: { file: 'old' } })
    })
    await expect(f.access.signer.signedUrlFor('file', { renew: false })).rejects.toThrow()
  })

  it('does not accept an unsigned bucket fallback when issuance fails or the host closes', async () => {
    const f = fixture()
    f.fetchTicket.mockResolvedValue(new Response(null, { status: 503 }))
    await expect(f.access.signer.signedUrlFor('file', { renew: false })).rejects.toThrow()
    f.access.dispose()
    expect(await f.access.allowsBucketObjects()).toBe(false)
    await expect(f.access.signer.signedUrlFor('file', { renew: false })).rejects.toThrow()
    expect(f.fetchTicket).toHaveBeenCalledTimes(1)
  })
})
