import type { NewApiTopupOrderStatus, PaymentOrderProgress } from './new-api-client'
import type { RelayBackendClient } from './relay-backend'
import { RealmAccountError, realmForExplicitSite } from './realm-account'
import type { RealmAccountSiteId } from './realm-account-service'

export type PaymentOrderStatusReader = () => Promise<NewApiTopupOrderStatus>
export type PaymentOrderProgressReader = () => Promise<PaymentOrderProgress>

export interface PaymentOrderStatusReaderOptions {
  client: Pick<RelayBackendClient, 'getSessionState' | 'getSessionRevision' | 'getTopupOrderStatus' | 'listTopupOrders'>
  getSiteId(): RealmAccountSiteId
  assertReady(): void
}

/** Bind the order to its authenticated owner before any asynchronous work.
 * Account revisions also reject logging out and back into the same account. */
function bindOrderReader<T>(
  options: Omit<PaymentOrderStatusReaderOptions, 'client'> & { client: Pick<RelayBackendClient, 'getSessionState' | 'getSessionRevision'> },
  tradeNo: string,
  read: (siteId: RealmAccountSiteId) => Promise<T>,
): (() => Promise<T>) | undefined {
  options.assertReady()
  const { client } = options
  const session = client.getSessionState()
  const revision = client.getSessionRevision?.()
  if (!tradeNo || !session.authenticated || !session.account || revision === undefined) return undefined
  const userId = session.account.userId
  const siteId = options.getSiteId()
  const realmId = realmForExplicitSite(siteId)
  let stale = false

  function assertOwner(): void {
    try {
      options.assertReady()
      const current = client.getSessionState()
      if (stale || !current.authenticated || current.account?.userId !== userId
        || options.getSiteId() !== siteId || realmForExplicitSite(options.getSiteId()) !== realmId
        || client.getSessionRevision?.() !== revision) throw new RealmAccountError('STALE')
    } catch {
      stale = true
      throw new RealmAccountError('STALE')
    }
  }

  return async () => {
    assertOwner()
    try {
      const status = await read(siteId)
      assertOwner()
      return status
    } catch (error) {
      assertOwner()
      throw error
    }
  }
}

async function readOrderStatus(
  client: PaymentOrderStatusReaderOptions['client'],
  siteId: RealmAccountSiteId,
  tradeNo: string,
): Promise<NewApiTopupOrderStatus> {
  if (client.getTopupOrderStatus) return client.getTopupOrderStatus(tradeNo)
  if (siteId !== 'solov') return 'unknown'
  const page = await client.listTopupOrders({ keyword: tradeNo })
  return page.orders.find((order) => order.tradeNo === tradeNo)?.status ?? 'unknown'
}

export function createPaymentOrderStatusReader(
  options: PaymentOrderStatusReaderOptions,
  tradeNo: string,
): PaymentOrderStatusReader | undefined {
  return bindOrderReader(options, tradeNo, (siteId) => readOrderStatus(options.client, siteId, tradeNo))
}

/** Same query, but keeps "paid and still being credited" apart from "not paid". */
export function createPaymentOrderProgressReader(
  options: Omit<PaymentOrderStatusReaderOptions, 'client'> & {
    client: PaymentOrderStatusReaderOptions['client'] & Pick<RelayBackendClient, 'getTopupOrderProgress'>
  },
  tradeNo: string,
): PaymentOrderProgressReader | undefined {
  const { client } = options
  return bindOrderReader<PaymentOrderProgress>(options, tradeNo, (siteId) => (
    client.getTopupOrderProgress ? client.getTopupOrderProgress(tradeNo) : readOrderStatus(client, siteId, tradeNo)
  ))
}
