import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { SourceMessages } from '../../message-center/types'
import { createAppCenterRuntime } from './app-center'
import type { UiDomainEnvironment } from './types'

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-app-center-runtime-'))

afterEach(async () => { await fs.promises.rm(directory, { recursive: true, force: true }) })

it('writes one log line when telling the page about a change fails', async () => {
  const listeners = new Set<() => void>()
  const source: SourceMessages = {
    read: async () => [],
    subscribe(listener) {
      const notify = () => listener(null)
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
  }
  let broken = false
  const exception = vi.fn()
  const environment = {
    userDataDirectory: directory,
    captureAccount: () => ({ lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, isCurrent: () => true }),
    connectedDomainIds: () => ['bots'],
    messageSources: () => new Map([['bots', source]]),
    readAppActivity() {
      if (broken) throw new Error('unreadable')
      return { items: [], failedDomainIds: [] }
    },
    runtimeLog: { exception },
  } as unknown as UiDomainEnvironment
  const runtime = createAppCenterRuntime(environment)
  runtime.service.subscribe(() => undefined)
  await runtime.service.getOverviewSnapshot()
  broken = true
  for (const notify of listeners) notify()
  await vi.waitFor(() => expect(exception).toHaveBeenCalledTimes(1))
  expect(exception).toHaveBeenCalledWith('main', 'app-center.activity-update-failed', expect.any(Error), { appId: 'companion' })
  runtime.dispose?.()
})
