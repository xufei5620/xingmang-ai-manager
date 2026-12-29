import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { SourceMessage, SourceMessages } from '../../message-center/types'
import { createAppCenterRuntime } from './app-center'
import type { UiDomainEnvironment } from './types'

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-app-center-runtime-'))

afterEach(async () => { await fs.promises.rm(directory, { recursive: true, force: true }) })

it('keeps mail failures separate from the latest report count and drops stale counts', async () => {
  const history: SourceMessage = {
    key: 'report:older', category: 'task', title: '邮件汇报', detail: '汇报已生成，9 封待回复',
    at: '2026-12-27T00:00:00.000Z', target: { kind: 'page', page: 'mail' },
  }
  const failure: SourceMessage = { ...history, key: 'settings-lost', category: 'waiting', detail: '邮箱设置无法读取，请重新连接邮箱' }
  let messages: readonly SourceMessage[] = [history, { ...history, key: 'report:latest', detail: '汇报已生成', mailPendingReplyCount: 3 }, failure]
  const source: SourceMessages = { read: async () => messages, subscribe: () => () => undefined }
  const runtime = createAppCenterRuntime({
    userDataDirectory: directory,
    captureAccount: () => ({ lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, isCurrent: () => true }),
    connectedDomainIds: () => ['mail', 'groupChat'],
    messageSources: () => new Map([['mail', source]]),
    readAppActivity: () => ({ items: [], failedDomainIds: [] }),
    runtimeLog: { exception: vi.fn() },
  } as unknown as UiDomainEnvironment)
  try {
    const snapshot = () => runtime.service.getAppResumeSnapshot({ appId: 'mail' })
    expect(await snapshot()).toMatchObject({
      ok: true, data: { mailPendingReplyCount: 3, pendingApprovals: [{ summary: failure.detail }] },
    })
    expect(await runtime.service.getAppResumeSnapshot({ appId: 'compare' })).not.toHaveProperty('data.mailPendingReplyCount')
    messages = [history]
    const cleared = await snapshot()
    expect(cleared).toMatchObject({ ok: true, data: { pendingApprovals: [] } })
    expect(cleared).not.toHaveProperty('data.mailPendingReplyCount')
  } finally {
    runtime.dispose?.()
  }
})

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
