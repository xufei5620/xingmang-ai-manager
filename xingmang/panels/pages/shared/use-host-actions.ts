import { useEffect, useState } from 'react'
import { createHostActionRunner, type HostActionRunner } from './host-action'

interface HostActions {
  readonly run: HostActionRunner['run']
  isBusy(key: string): boolean
  readonly anyBusy: boolean
}

const nothingBusy: ReadonlySet<string> = new Set()

/** scope 变了（换账号、换了一篇文章）或者离开页面，之前交出去的动作都不再管。 */
export function useHostActions(scope: string | number = ''): HostActions {
  const [busy, setBusy] = useState(nothingBusy)
  const [runner] = useState(() => createHostActionRunner(setBusy))
  useEffect(() => () => runner.reset(), [runner, scope])
  return { run: runner.run, isBusy: (key) => busy.has(key), anyBusy: busy.size > 0 }
}
