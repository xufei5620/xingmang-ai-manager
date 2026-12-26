import { createWorkbenchDownloadGuard, guardedWorkbenchFetch } from './workbench-download'

interface AntigravityDownloadOptions {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  beforeDownload?(): Promise<void>
  assertNewInstallCurrent?(): void
}

/** 下载器会重试网络故障，测速失败也会继续下原包。拒绝本次资格时要一起停掉，不能再走另一条路。 */
export function guardAntigravityDownloads<T extends AntigravityDownloadOptions>(input: T): T {
  if (!input.beforeDownload && !input.assertNewInstallCurrent) return input
  const { signal, beforeDownload, assertCurrent } = createWorkbenchDownloadGuard(
    input.signal, () => input.beforeDownload?.(), input.assertNewInstallCurrent,
  )
  return {
    ...input, signal, beforeDownload, assertNewInstallCurrent: assertCurrent,
    fetchImpl: guardedWorkbenchFetch(input.fetchImpl ?? fetch, signal, beforeDownload, assertCurrent),
  }
}

/** 启动下载线路本身也可能出网，不能等到取清单的第一条请求才查。 */
export async function withAntigravityDownloadSource<T>(options: AntigravityDownloadOptions, start: () => Promise<T>): Promise<T> {
  if (options.beforeDownload) await options.beforeDownload()
  options.signal?.throwIfAborted()
  options.assertNewInstallCurrent?.()
  return start()
}
