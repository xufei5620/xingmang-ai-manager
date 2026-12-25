import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveWindowsSystemRoot, SYSTEM_ROOT_DEVICE_PATH } from './windows-system-root'

const corePair = ['D:\\Windows\\SYSTEM32\\ntdll.dll', 'D:\\Windows\\System32\\KERNEL32.DLL']

type ReportWithExcludeNetwork = NodeJS.ProcessReport & { excludeNetwork?: boolean }

async function withMockedWindowsReport<T>(
  run: (ctx: {
    loadFresh: () => Promise<typeof import('./windows-system-root')>
    report: ReportWithExcludeNetwork
  }) => Promise<T>,
): Promise<T> {
  const report = process.report as ReportWithExcludeNetwork
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  const originalGetReportDescriptor = Object.getOwnPropertyDescriptor(report, 'getReport')
  const hasOwnExcludeNetwork = Object.prototype.hasOwnProperty.call(report, 'excludeNetwork')
  const originalExcludeNetwork = report.excludeNetwork

  vi.resetModules()
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

  try {
    return await run({
      loadFresh: () => import('./windows-system-root'),
      report,
    })
  } finally {
    vi.restoreAllMocks()
    vi.resetModules()
    if (originalGetReportDescriptor) {
      Object.defineProperty(report, 'getReport', originalGetReportDescriptor)
    }
    if (hasOwnExcludeNetwork) {
      report.excludeNetwork = originalExcludeNetwork
    } else if (originalExcludeNetwork !== undefined) {
      report.excludeNetwork = originalExcludeNetwork
    } else {
      delete report.excludeNetwork
    }
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor)
    }
  }
}

function objectManager(answer: string) {
  const asked: string[] = []
  return {
    asked,
    realpathSystemRoot(devicePath: string) {
      asked.push(devicePath)
      return answer
    },
  }
}

describe('Windows SystemRoot', () => {
  it('stays a leaf the release gate can load from source', () => {
    const source = fs.readFileSync(path.join(__dirname, 'windows-system-root.ts'), 'utf8')
    const specifiers = [...source.matchAll(/\bfrom\s+'([^']+)'|\brequire\(\s*'([^']+)'\s*\)|\bimport\(\s*'([^']+)'\s*\)/g)]
      .map((match) => match[1] ?? match[2] ?? match[3])
    expect(specifiers.length).toBeGreaterThan(0)
    expect(specifiers.filter((specifier) => !specifier.startsWith('node:'))).toEqual([])
  })

  it('takes the root the core modules name without asking the object manager', () => {
    const lookup = objectManager('E:\\Windows')
    expect(resolveWindowsSystemRoot({ platform: 'win32', sharedObjects: corePair, realpathSystemRoot: lookup.realpathSystemRoot })).toBe('D:\\Windows')
    expect(lookup.asked).toEqual([])
  })

  it('asks the object manager only when the core modules name nothing', () => {
    const lookup = objectManager('E:\\Windows\\')
    expect(resolveWindowsSystemRoot({ platform: 'win32', sharedObjects: [], realpathSystemRoot: lookup.realpathSystemRoot })).toBe('E:\\Windows')
    expect(lookup.asked).toEqual([SYSTEM_ROOT_DEVICE_PATH])
  })

  it('refuses a root the core modules name but the check rejects, without a second opinion', () => {
    const lookup = objectManager('E:\\Windows')
    expect(() => resolveWindowsSystemRoot({
      platform: 'win32',
      sharedObjects: ['C:\\Win\0dows\\System32\\ntdll.dll', 'C:\\Win\0dows\\System32\\kernel32.dll'],
      realpathSystemRoot: lookup.realpathSystemRoot,
    })).toThrow('无法解析可信的 Windows SystemRoot 目录')
    expect(lookup.asked).toEqual([])
  })

  it('refuses off Windows without asking the object manager', () => {
    const lookup = objectManager('E:\\Windows')
    expect(() => resolveWindowsSystemRoot({ platform: 'darwin', sharedObjects: corePair, realpathSystemRoot: lookup.realpathSystemRoot }))
      .toThrow('仅支持 Windows')
    expect(lookup.asked).toEqual([])
  })

  it('sets process.report.excludeNetwork to true during getReport and restores false afterwards', async () => {
    await withMockedWindowsReport(async ({ loadFresh, report }) => {
      report.excludeNetwork = false
      const observedDuringCall: Array<boolean | undefined> = []
      vi.spyOn(report, 'getReport').mockImplementation(() => {
        observedDuringCall.push(report.excludeNetwork)
        return { sharedObjects: corePair } as unknown as ReturnType<typeof process.report.getReport>
      })

      const mod = await loadFresh()
      expect(mod.resolveWindowsSystemRoot()).toBe('D:\\Windows')
      expect(observedDuringCall).toEqual([true])
      expect(report.excludeNetwork).toBe(false)
    })
  })

  it('preserves process.report.excludeNetwork when it was already true', async () => {
    await withMockedWindowsReport(async ({ loadFresh, report }) => {
      report.excludeNetwork = true
      const observedDuringCall: Array<boolean | undefined> = []
      vi.spyOn(report, 'getReport').mockImplementation(() => {
        observedDuringCall.push(report.excludeNetwork)
        return { sharedObjects: corePair } as unknown as ReturnType<typeof process.report.getReport>
      })

      const mod = await loadFresh()
      expect(mod.deriveWindowsSystemRoot({ platform: 'win32' })).toBe('D:\\Windows')
      expect(observedDuringCall).toEqual([true])
      expect(report.excludeNetwork).toBe(true)
    })
  })

  it('restores process.report.excludeNetwork when getReport throws and does not cache failures', async () => {
    await withMockedWindowsReport(async ({ loadFresh, report }) => {
      report.excludeNetwork = false
      let failGetReport = true
      const observedDuringCall: Array<boolean | undefined> = []
      const spy = vi.spyOn(report, 'getReport').mockImplementation(() => {
        observedDuringCall.push(report.excludeNetwork)
        if (failGetReport) throw new Error('synthetic getReport failure')
        return { sharedObjects: corePair } as unknown as ReturnType<typeof process.report.getReport>
      })
      const realpathSpy = vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
        throw new Error('object manager unavailable')
      })

      const mod = await loadFresh()
      expect(() => mod.deriveWindowsSystemRoot({ platform: 'win32' })).toThrow('核心模块')
      expect(report.excludeNetwork).toBe(false)

      expect(() => mod.resolveWindowsSystemRoot()).toThrow('设备路径')
      expect(report.excludeNetwork).toBe(false)
      expect(spy).toHaveBeenCalledTimes(2)
      expect(observedDuringCall).toEqual([true, true])

      failGetReport = false
      realpathSpy.mockRestore()
      expect(mod.resolveWindowsSystemRoot()).toBe('D:\\Windows')
      expect(mod.resolveWindowsSystemRoot()).toBe('D:\\Windows')
      expect(spy).toHaveBeenCalledTimes(3)
      expect(observedDuringCall).toEqual([true, true, true])
      expect(report.excludeNetwork).toBe(false)
    })
  })

  it('caches default resolution once per module load and bypasses cache for test options', async () => {
    await withMockedWindowsReport(async ({ loadFresh, report }) => {
      report.excludeNetwork = false
      const spy = vi.spyOn(report, 'getReport').mockImplementation(
        () => ({ sharedObjects: corePair }) as unknown as ReturnType<typeof process.report.getReport>,
      )

      const mod = await loadFresh()
      // Passing explicit test options neither populates nor reads the default cache.
      expect(mod.resolveWindowsSystemRoot({ platform: 'win32', sharedObjects: ['C:\\Win\\System32\\ntdll.dll', 'C:\\Win\\System32\\kernel32.dll'] })).toBe('C:\\Win')
      expect(spy).toHaveBeenCalledTimes(0)

      expect(mod.resolveWindowsSystemRoot()).toBe('D:\\Windows')
      expect(mod.resolveWindowsSystemRoot()).toBe('D:\\Windows')
      expect(spy).toHaveBeenCalledTimes(1)
      expect(report.excludeNetwork).toBe(false)

      // Subsequent test-seamed calls still honor their explicit inputs.
      expect(mod.resolveWindowsSystemRoot({ sharedObjects: ['C:\\Other\\System32\\ntdll.dll', 'C:\\Other\\System32\\kernel32.dll'] })).toBe('C:\\Other')
      expect(spy).toHaveBeenCalledTimes(1)
    })
  })
})
