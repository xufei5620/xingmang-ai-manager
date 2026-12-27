import fc from 'fast-check'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_CENTER_APP_IDS, type AppCenterActiveTaskSummary, type AppCenterAppId, type AppCenterDomainEvent } from '../ui-bridge/core/app-center-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { appCenterDomain } from '../ui-bridge/domains/app-center'
import { createAppChoiceStore, parseAppChoice, type AppChoiceStore } from './choice-store'
import { createAppCenterService, defaultMyAppIds, type AppActivityReport } from './service'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-app-center-'))
  directories.push(directory)
  return path.join(directory, 'app-center')
}

function lease(userId = 7, sessionRevision = 1, siteId: 'xm' | 'api' = 'xm'): UiAccountLease {
  return { siteId, userId, sessionRevision }
}

function task(appId: AppCenterAppId, phase: AppCenterActiveTaskSummary['phase'] = 'running'): AppCenterActiveTaskSummary {
  return {
    taskId: `${appId}-${phase}`, appId, title: '整理资料', phase, currentStepLabel: '第 2 步', startedAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:01:00.000Z', elapsedMs: 60_000, continuesInBackground: true,
  }
}

const approval = { approvalId: 'a1', appId: 'compare', kind: 'question', title: '选一个版本', summary: '等你选', stepLabel: '待选择', createdAt: '2026-12-26T00:00:00.000Z' } as const
const alert = { alertId: 'e1', appId: 'mail', severity: 'error', customerMessage: '今天的邮件没收到', createdAt: '2026-12-26T00:00:00.000Z' } as const

function createFixture(overridden: { directory?: string; store?: AppChoiceStore; connected?: string[] } = {}) {
  const directory = overridden.directory ?? createDirectory()
  let current: UiAccountLease | null = lease()
  let report: AppActivityReport = { items: [], failedDomainIds: [] }
  const noteReadFailure = vi.fn()
  const controller = createAppCenterService({
    store: overridden.store ?? createAppChoiceStore(directory),
    captureAccount() {
      const captured = current
      return captured && { lease: captured, isCurrent: () => current === captured }
    },
    connectedDomainIds: () => overridden.connected ?? ['mail', 'groupChat', 'canvas'],
    readActivity: () => report,
    noteReadFailure,
    now: () => new Date('2026-12-26T01:00:00.000Z'),
  })
  const events: AppCenterDomainEvent[] = []
  controller.service.subscribe((event) => events.push(event))
  async function chosen(): Promise<string[]> {
    const result = await controller.service.listApps()
    return result.ok ? result.data.filter(({ inMyApps }) => inMyApps).map(({ appId }) => appId) : [result.error.code]
  }
  return {
    ...controller, directory, events, chosen, noteReadFailure,
    setReport(next: Partial<AppActivityReport>) { report = { items: [], failedDomainIds: [], ...next } },
    switchTo(next: UiAccountLease | null) {
      current = next
      controller.resetForAccount(next)
    },
  }
}

describe('app center choices', () => {
  it('keeps an app off the sidebar once the customer took it off, over a restart', async () => {
    const fixture = createFixture()
    expect(await fixture.chosen()).toContain('mail')
    const kept = defaultMyAppIds.filter((appId) => appId !== 'mail')
    await fixture.service.setMyApps({ appIds: kept })
    expect(fs.readFileSync(path.join(fixture.directory, 'xm-7.json'), 'utf8')).toBe(`${JSON.stringify({ version: 1, appIds: kept })}\n`)
    const reopened = createFixture({ directory: fixture.directory })
    expect((await reopened.chosen()).sort()).toEqual([...kept].sort())
    // 换成别人再换回来，也还是他自己定的那样。
    reopened.switchTo(lease(8, 2))
    expect(await reopened.chosen()).toContain('mail')
    reopened.switchTo(lease(7, 3))
    expect(await reopened.chosen()).not.toContain('mail')
  })

  it('starts with the same apps the sidebar shows by default', async () => {
    const ids: Partial<Record<AppCenterAppId, string>> = { workbench: 'coding', canvas: 'canvas', companion: 'bots', compare: 'group-chat', mail: 'mail' }
    // 主进程的类型检查不收 .tsx，所以读源码核对，不直接引界面那份。
    const navigation = fs.readFileSync(path.join(__dirname, '../../xingmang/panels/app/navigation.ts'), 'utf8')
    expect(navigation).toContain(`defaultPinnedAppIds: ReadonlyArray<string> = [${defaultMyAppIds.map((id) => `'${ids[id]}'`).join(', ')}]`)
    expect((await createFixture().chosen()).sort()).toEqual([...defaultMyAppIds].sort())
  })

  it('keeps each account apart and remembers the choice after a restart', async () => {
    const fixture = createFixture()
    expect(await fixture.service.setMyApps({ appIds: ['mail', 'mail'] })).toMatchObject({ ok: true })
    fixture.switchTo(lease(8, 2))
    expect(await fixture.chosen()).toHaveLength(defaultMyAppIds.length)
    await fixture.service.setMyApps({ appIds: [] })
    expect(await fixture.chosen()).toEqual([])
    // 同一个编号在两个站点是两个人。
    fixture.switchTo(lease(7, 3, 'api'))
    expect(await fixture.chosen()).toHaveLength(defaultMyAppIds.length)
    expect(await createFixture({ directory: fixture.directory }).chosen()).toEqual(['mail'])
    expect(fs.readdirSync(fixture.directory).sort()).toEqual(['xm-7.json', 'xm-8.json'])
  })

  it('writes one at a time so the last click wins', async () => {
    const fixture = createFixture()
    await Promise.all([
      fixture.service.setMyApps({ appIds: ['mail'] }),
      fixture.service.setMyApps({ appIds: ['canvas'] }),
      fixture.service.setMyApps({ appIds: ['compare'] }),
    ])
    expect(await createFixture({ directory: fixture.directory }).chosen()).toEqual(['compare'])
  })

  it('drops a save that an account switch overtook: nothing written, no event', async () => {
    const fixture = createFixture()
    const saving = fixture.service.setMyApps({ appIds: ['mail'] })
    fixture.switchTo(lease(8, 2))
    fixture.events.length = 0
    expect(await saving).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(fixture.events).toEqual([])
    expect(fs.existsSync(fixture.directory) ? fs.readdirSync(fixture.directory) : []).toEqual([])
  })

  it('does not claim a choice was saved when the disk refused it, and lets the next one through', async () => {
    const write = vi.fn<AppChoiceStore['write']>().mockRejectedValueOnce(new Error('ENOSPC')).mockResolvedValue(undefined)
    const fixture = createFixture({ store: { read: () => null, write } })
    await expect(fixture.service.setMyApps({ appIds: ['mail'] })).rejects.toThrow('ENOSPC')
    expect(await fixture.chosen()).toHaveLength(defaultMyAppIds.length)
    expect(fixture.events).toEqual([])
    expect(await fixture.service.setMyApps({ appIds: ['mail'] })).toMatchObject({ ok: true })
  })

  it('falls back to the defaults when the file is damaged or replaced by a link', async () => {
    const fixture = createFixture()
    fs.mkdirSync(fixture.directory)
    fs.writeFileSync(path.join(fixture.directory, 'xm-7.json'), '{"version":1,')
    expect(await fixture.chosen()).toHaveLength(defaultMyAppIds.length)
    expect(parseAppChoice('{"version":1,"appIds":["mail","from-a-newer-version","mail"]}')).toEqual(['mail'])
    expect(parseAppChoice('{"version":2,"appIds":["mail"]}')).toBeNull()
  })

  it.runIf(process.platform !== 'win32')('refuses to read or write through a planted link', async () => {
    const fixture = createFixture()
    fs.mkdirSync(fixture.directory)
    const outside = path.join(path.dirname(fixture.directory), 'outside.json')
    fs.writeFileSync(outside, '{"version":1,"appIds":["mail"]}')
    fs.symlinkSync(outside, path.join(fixture.directory, 'xm-7.json'))
    expect(await fixture.chosen()).toHaveLength(defaultMyAppIds.length)
    expect(fixture.noteReadFailure).toHaveBeenCalledOnce()
    await expect(fixture.service.setMyApps({ appIds: ['canvas'] })).rejects.toThrow()
    expect(fs.readFileSync(outside, 'utf8')).toBe('{"version":1,"appIds":["mail"]}')
  })

  it('never builds a file name out of anything but a known site and a numeric user, with random inputs', () => {
    const directory = createDirectory()
    const store = createAppChoiceStore(directory)
    fc.assert(fc.property(fc.anything(), fc.anything(), (siteId, userId) => {
      fc.pre(!((siteId === 'xm' || siteId === 'api') && Number.isSafeInteger(userId) && Number(userId) > 0))
      expect(() => store.read({ siteId, userId } as never)).toThrow('缺少账号')
    }))
    fc.assert(fc.property(fc.string(), (content) => {
      const parsed = parseAppChoice(content)
      expect(parsed === null || parsed.every((id) => APP_CENTER_APP_IDS.includes(id))).toBe(true)
    }))
  })
})

describe('app center state', () => {
  it('returns running work, its step and what waits for the customer in one call', async () => {
    const fixture = createFixture()
    fixture.setReport({ items: [{ tasks: [task('compare'), task('mail'), task('compare', 'completed')], approvals: [approval] }, { alerts: [alert] }] })
    expect(await fixture.service.getAppResumeSnapshot({ appId: 'compare' })).toMatchObject({
      ok: true,
      data: { sessionRevision: 1, activeTasks: [{ taskId: 'compare-running', currentStepLabel: '第 2 步' }, { taskId: 'compare-completed' }], pendingApprovals: [{ approvalId: 'a1' }], recentAlerts: [] },
    })
    expect(await fixture.service.getOverviewSnapshot()).toMatchObject({ ok: true, data: { totalActiveTaskCount: 2, totalPendingApprovalCount: 1, activeAppId: null } })
  })

  it('says it could not read an app instead of reporting nothing to do', async () => {
    const fixture = createFixture()
    fixture.setReport({ failedDomainIds: ['groupChat'] })
    await expect(fixture.service.getAppResumeSnapshot({ appId: 'compare' })).rejects.toThrow()
    await expect(fixture.service.getOverviewSnapshot()).rejects.toThrow()
    expect(await fixture.service.getAppResumeSnapshot({ appId: 'mail' })).toMatchObject({ ok: true })
  })

  it('announces what waits for the customer when a source changes, and stays quiet when it could not be read', async () => {
    const fixture = createFixture()
    fixture.setReport({ items: [{ approvals: [approval] }] })
    await fixture.activityChanged('compare')
    expect(fixture.events.at(-1)).toMatchObject({ type: 'app-resume-updated', snapshot: { appId: 'compare', pendingApprovals: [{ approvalId: 'a1' }] } })
    fixture.setReport({ failedDomainIds: ['groupChat'] })
    await fixture.activityChanged('compare')
    expect(fixture.events).toHaveLength(1)
  })

  it('drops an answer that was still being read when the account changed', async () => {
    const directory = createDirectory()
    let current: UiAccountLease | null = lease()
    let answer: (report: AppActivityReport) => void = () => undefined
    const { service, activityChanged } = createAppCenterService({
      store: createAppChoiceStore(directory),
      captureAccount() {
        const captured = current
        return captured && { lease: captured, isCurrent: () => current === captured }
      },
      connectedDomainIds: () => ['groupChat'],
      readActivity: () => new Promise((resolve) => { answer = resolve }),
      noteReadFailure: vi.fn(),
    })
    const listener = vi.fn()
    service.subscribe(listener)
    const asked = service.getAppResumeSnapshot({ appId: 'compare' })
    current = lease(8, 2)
    answer({ items: [{ approvals: [approval] }], failedDomainIds: [] })
    expect(await asked).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    const changing = activityChanged('compare')
    current = lease(9, 3)
    answer({ items: [{ approvals: [approval] }], failedDomainIds: [] })
    await changing
    expect(listener).not.toHaveBeenCalled()
  })

  it('keeps the newer count when two reads come back in the wrong order', async () => {
    const answers: ((report: AppActivityReport) => void)[] = []
    const { service, activityChanged } = createAppCenterService({
      store: createAppChoiceStore(createDirectory()),
      captureAccount: () => ({ lease: lease(), isCurrent: () => true }),
      connectedDomainIds: () => ['groupChat'],
      readActivity: () => new Promise((resolve) => { answers.push(resolve) }),
      noteReadFailure: vi.fn(),
    })
    const counts: number[] = []
    service.subscribe((event) => { if (event.type === 'app-resume-updated') counts.push(event.snapshot.pendingApprovals.length) })
    const alert = { alertId: 'w1', appId: 'compare' as const, title: '提醒', customerMessage: '提醒', severity: 'warning' as const, createdAt: '2026-12-26T00:00:00.000Z' }
    const older = { items: [{ approvals: [approval], alerts: [alert] }], failedDomainIds: [] }
    const newer = { items: [{ alerts: [alert] }], failedDomainIds: [] }
    const first = activityChanged('compare')
    const acknowledged = service.acknowledgeAlert({ appId: 'compare', alertId: 'w1' })
    const overview = service.getOverviewSnapshot()
    const second = activityChanged('compare')
    answers[3](newer)
    await second
    for (const answer of answers.slice(0, 3)) answer(older)
    await first
    expect(await acknowledged).toMatchObject({ ok: true, data: { pendingApprovals: [] } })
    expect(await overview).toMatchObject({ ok: true, data: { totalPendingApprovalCount: 0 } })
    expect(counts.length).toBeGreaterThan(1)
    expect(new Set(counts)).toEqual(new Set([0]))
  })

  it('leaving an app cancels nothing and falls back to the one still open', async () => {
    const fixture = createFixture()
    fixture.setReport({ items: [{ tasks: [task('canvas')] }] })
    await fixture.service.notifyViewVisibility({ appId: 'canvas', visible: true })
    await fixture.service.notifyViewVisibility({ appId: 'mail', visible: true })
    expect(fixture.events.at(-1)).toMatchObject({ type: 'app-resume-updated', snapshot: { appId: 'mail', isViewActive: true } })
    await fixture.service.notifyViewVisibility({ appId: 'mail', visible: false })
    expect(fixture.events.at(-1)).toMatchObject({ type: 'view-visibility-changed', visible: false, activeAppId: 'canvas' })
    expect(await fixture.service.notifyViewVisibility({ appId: 'canvas', visible: false })).toMatchObject({
      ok: true, data: { cancelledCount: 0, backgroundTasksPreserved: true, resumeSnapshot: { activeTasks: [{ taskId: 'canvas-running' }] } },
    })
  })

  it('makes only the canvas yield while recharge or settings is on top', async () => {
    const fixture = createFixture()
    await fixture.service.notifyViewVisibility({ appId: 'mail', visible: true })
    expect(await fixture.service.setOverlayState({ overlay: 'billing' })).toMatchObject({ data: { canvasYieldedForOverlay: false } })
    await fixture.service.notifyViewVisibility({ appId: 'canvas', visible: true })
    expect(await fixture.service.setOverlayState({ overlay: 'settings' })).toMatchObject({ data: { canvasYieldedForOverlay: true, canvasCapabilitiesChanged: false } })
    expect(await fixture.service.setOverlayState({ overlay: 'none' })).toMatchObject({ data: { canvasYieldedForOverlay: false } })
    fixture.resetView()
    expect(await fixture.service.getOverviewSnapshot()).toMatchObject({ data: { activeAppId: null, activeOverlay: 'none' } })
  })

  it('remembers a seen alert until the account changes', async () => {
    const fixture = createFixture()
    fixture.setReport({ items: [{ alerts: [alert] }] })
    expect(await fixture.service.acknowledgeAlert({ appId: 'canvas', alertId: 'e1' })).toMatchObject({ error: { code: 'ALERT_NOT_FOUND' } })
    expect(await fixture.service.acknowledgeAlert({ appId: 'mail', alertId: 'e1' })).toMatchObject({ data: { recentAlerts: [{ acknowledged: true }] } })
    fixture.switchTo(lease(8, 2))
    expect(fixture.events.at(-1)).toEqual({ type: 'account-scope-reset', sessionRevision: 2, lease: lease(8, 2), clearRendererDrafts: true })
    expect(await fixture.service.getAppResumeSnapshot({ appId: 'mail' })).toMatchObject({ data: { recentAlerts: [{ acknowledged: false }] } })
  })

  it('marks an app whose domain is not connected, and refuses everything when signed out', async () => {
    const fixture = createFixture({ connected: ['mail'] })
    const apps = await fixture.service.listApps()
    expect(apps.ok && apps.data.filter(({ availability }) => availability.status === 'available').map(({ appId }) => appId)).toEqual(['chat', 'mail', 'tools'])
    fixture.switchTo(null)
    const { service } = fixture
    for (const result of await Promise.all([
      service.listApps(), service.setMyApps({ appIds: [] }), service.getAppResumeSnapshot({ appId: 'mail' }), service.getOverviewSnapshot(),
      service.notifyViewVisibility({ appId: 'mail', visible: true }), service.setOverlayState({ overlay: 'none' }), service.acknowledgeAlert({ appId: 'mail', alertId: 'e1' }),
    ])) expect(result).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('sends nothing after dispose', async () => {
    const fixture = createFixture()
    fixture.dispose()
    await fixture.service.setOverlayState({ overlay: 'billing' })
    expect(fixture.events).toEqual([])
  })
})

describe('app center input checks', () => {
  const valid: Record<string, Record<string, unknown>> = {
    setMyApps: { appIds: ['mail'] },
    getAppResumeSnapshot: { appId: 'mail' },
    notifyViewVisibility: { appId: 'mail', visible: true },
    setOverlayState: { overlay: 'billing' },
    acknowledgeAlert: { appId: 'mail', alertId: 'e1' },
  }

  it('accepts exactly the documented fields of every method', () => {
    for (const [name, { input }] of Object.entries(appCenterDomain.methods)) {
      if (typeof input !== 'function') {
        expect(valid[name]).toBeUndefined()
        continue
      }
      const value = valid[name]
      expect(input(value)).toEqual(value)
      expect(() => input({ ...value, extra: 1 }), name).toThrow()
      for (const key of Object.keys(value)) expect(() => input({ ...value, [key]: undefined }), `${name}.${key}`).toThrow()
    }
  })

  it('refuses unknown apps and oversized lists', () => {
    const { setMyApps } = appCenterDomain.methods
    expect(() => setMyApps.input({ appIds: ['../mail'] })).toThrow()
    expect(() => setMyApps.input({ appIds: Array.from({ length: 10 }, () => 'mail') })).toThrow()
  })
})
