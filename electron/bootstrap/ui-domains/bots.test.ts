import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotsServiceOptions } from '../../bots/bots-service'
import { createBotsRuntime } from './bots'
import type { UiDomainEnvironment } from './types'

const calls = vi.hoisted(() => ({
  direct: vi.fn(async () => ''), brokered: vi.fn(async () => undefined), administrator: vi.fn(async () => true),
  getPath: vi.fn((_name: string) => '/customer'),
  options: null as BotsServiceOptions | null,
}))
vi.mock('electron', () => ({ app: { getPath: calls.getPath }, dialog: {}, safeStorage: {}, shell: { openPath: calls.direct, openExternal: calls.direct } }))
vi.mock('../../system-shell', async (original) => {
  const { createExternalShellLauncher } = await original<typeof import('../../system-shell')>()
  return {
    createExternalShellLauncher: (options: { platform?: NodeJS.Platform } = {}) => options.platform
      ? createExternalShellLauncher({ ...options, fallbackShell: { openPath: calls.direct, openExternal: calls.direct as unknown as () => Promise<void> } })
      : { openPath: calls.brokered, openExternal: calls.brokered },
  }
})
vi.mock('../../windows-elevation', () => ({ inspectCurrentWindowsProcessAdministrator: calls.administrator }))
vi.mock('../../print-page-window', () => ({ printHtml: vi.fn() }))
vi.mock('./unattended', () => ({ resolveUnattendedParts: () => ({}), resolveAccountSiteId: () => 'xm' }))
vi.mock('../../bots/bots-service', () => ({
  createBotsService(options: BotsServiceOptions) {
    calls.options = options
    return { start: async () => undefined, activeWork: () => ({ asking: 0, moving: 0, unsaved: 1 }) }
  },
}))

async function open(): Promise<void> {
  createBotsRuntime({ platform: 'win32', userDataDirectory: '/data', accountSessionReady: Promise.resolve(), runtimeLog: { exception: vi.fn() } } as unknown as UiDomainEnvironment)
  await new Promise((resolve) => setImmediate(resolve))
  await calls.options!.openPath('C:\\result.xlsx')
  await calls.options!.openExternal('https://example.com/1')
}

describe('opening files and pages for the customer', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('reports answers held in memory to the quit warning without counting them as another request', () => {
    const runtime = createBotsRuntime({ platform: 'win32', userDataDirectory: '/data', accountSessionReady: Promise.resolve(), runtimeLog: { exception: vi.fn() } } as unknown as UiDomainEnvironment)
    expect(runtime.activeWork?.()).toContainEqual({ label: 'Bot 回答', count: 1, mayCost: false, unsaved: true })
  })

  it('never opens them directly while running as administrator', async () => {
    calls.administrator.mockResolvedValue(true)
    await open()
    expect([calls.brokered.mock.calls.length, calls.direct.mock.calls.length]).toEqual([2, 0])
  })

  it('treats a failed check as administrator', async () => {
    calls.administrator.mockRejectedValue(new Error('no answer'))
    await open()
    expect([calls.brokered.mock.calls.length, calls.direct.mock.calls.length]).toEqual([2, 0])
  })

  it('opens them directly for an ordinary user', async () => {
    calls.administrator.mockResolvedValue(false)
    await open()
    expect([calls.brokered.mock.calls.length, calls.direct.mock.calls.length]).toEqual([0, 2])
  })
})

describe('finding the folders of the customer', () => {
  it.each(['desktop', 'documents', 'downloads'])('still starts when the system cannot name the %s folder, and asks again each time', async (missing) => {
    calls.administrator.mockResolvedValue(false)
    calls.getPath.mockImplementation((name) => {
      if (name === missing) throw new Error(`Failed to get '${name}' path`)
      return `/customer/${name}`
    })
    await open()
    const { findPlace, findDocuments } = calls.options!
    const find = () => ({ desktop: findPlace('desktop'), documents: findDocuments(), downloads: findPlace('downloads') })
    const all = { desktop: '/customer/desktop', documents: '/customer/documents', downloads: '/customer/downloads' }
    expect(find()).toEqual({ ...all, [missing]: null })
    calls.getPath.mockImplementation((name) => `/customer/${name}`)
    expect(find()).toEqual(all)
  })
})
