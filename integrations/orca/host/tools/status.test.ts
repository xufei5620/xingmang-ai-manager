import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ServiceSwitches } from '../../../../electron/service-status'
import { packagedUpdateFeed } from '../../../../electron/update-feed-route'
import { createOrcaToolStatus } from './status'

const switches = vi.hoisted(() => ({
  read: vi.fn<() => ServiceSwitches | null>(),
  write: vi.fn(async (_value: ServiceSwitches) => undefined),
}))
vi.mock('../../../../electron/service-switches-store', () => ({ createServiceSwitchesStore: () => switches }))
vi.mock('../../../../electron/cli-model-hints-store', () => ({
  createCliModelHintsStore: () => ({ read: () => null, write: async () => undefined }),
}))

function fixture(data: ServiceSwitches | null, stored: ServiceSwitches | null = null) {
  switches.read.mockReturnValue(stored)
  switches.write.mockClear()
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    if (!data) throw new Error('offline')
    return Response.json(data)
  })
  const service = createOrcaToolStatus({
    dataDir: path.resolve('mock-data'), version: '3.4.0', macRunsArm64: false, fetch, runtimeLog: { exception: vi.fn() },
  })
  service.start()
  return { service, gate: service.ipc.remoteFeatures, fetch }
}

describe('Orca feature switches', () => {
  it('waits for an in-flight remote disable even with an empty cached list', async () => {
    const document: ServiceSwitches = { featuresOff: [{ feature: 'install:codexDesktop' }] }
    const { gate, service, fetch } = fixture(document, {})
    try {
      await expect(gate.assertOn('install:codexDesktop', '已停用')).rejects.toThrow('已停用')
      await expect(gate.assertOn('launch:codexDesktop', '已停用')).resolves.toBeUndefined()
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledWith(packagedUpdateFeed().serviceStatusUrl, expect.objectContaining({
        credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal),
      }))
      expect(switches.write).toHaveBeenCalledWith(document)
    } finally {
      service.dispose()
    }
    await expect(gate.assertOn('launch:codexDesktop', '已停用')).rejects.toThrow('无法确认')
  })

  it('denies access when there is no known status and retains the last valid disable offline', async () => {
    const first = fixture(null)
    try {
      expect(first.gate.isOff('install:workbuddy')).toBe(true)
      await expect(first.gate.assertOn('install:workbuddy', '已停用')).rejects.toThrow('无法确认')
      expect(switches.write).not.toHaveBeenCalled()
    } finally {
      first.service.dispose()
    }
    const remembered = fixture(null, { featuresOff: [{ feature: 'install:workbuddy' }] })
    try {
      await expect(remembered.gate.assertOn('install:workbuddy', '已停用')).rejects.toThrow('已停用')
      expect(switches.write).not.toHaveBeenCalled()
    } finally {
      remembered.service.dispose()
    }
  })
})
