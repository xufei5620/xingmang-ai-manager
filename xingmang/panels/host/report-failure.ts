import type { UiRecoveryPage } from './bridge'

function describe(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 500)
}

/** 整个界面画不出来了：只告诉主进程，由它换页。 */
export function reportUiFailure(page: UiRecoveryPage, error: unknown): void {
  void window.xingmangUi?.recovery.reportFailure({ page, message: describe(error) }).catch(() => undefined)
}
