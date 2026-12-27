import type { InvoiceDomainService } from '../../../../core/invoice-contract'
import type { PaymentDomainService } from '../../../../core/payment-contract'
import type { UsageDomainService } from '../../../../core/usage-contract'
import type { UiDomainApi } from '../../bridge'

// 单独一个文件：主进程的对账用例（electron/ui-bridge/ui-bridge.test.ts）也要看到这几个，它不认界面组件。
declare module '../../bridge' {
  interface UiDomainApis {
    readonly invoice: UiDomainApi<InvoiceDomainService>
    readonly payments: UiDomainApi<PaymentDomainService>
    readonly usage: UiDomainApi<UsageDomainService>
  }
}
