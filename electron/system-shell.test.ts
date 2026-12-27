import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildWindowsShellLaunchPlan,
  createExternalShellLauncher,
  resolveWindowsExplorerExecutable,
  type WindowsShellLaunchPlan,
} from './system-shell'

// 真的 spawn 会在开发的电脑上弹出资源管理器，这里只记下交给系统的是什么。
const started = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', async (importActual) => ({ ...await importActual<typeof import('node:child_process')>(), spawn: started.spawn }))

const machinePaths = {
  systemRoot: 'D:\\Windows',
  system32: 'D:\\Windows\\System32',
  programFiles: 'D:\\Program Files',
  programFilesX86: 'D:\\Program Files (x86)',
  programData: 'D:\\ProgramData',
}

describe('system shell launcher', () => {
  it('resolves only the canonical Explorer in the trusted SystemRoot', () => {
    const expected = 'D:\\Windows\\explorer.exe'
    expect(resolveWindowsExplorerExecutable({
      platform: 'win32',
      machinePaths,
      isFile: (candidate) => candidate === expected,
      realPath: (candidate) => candidate,
    })).toBe(expected)

    expect(() => resolveWindowsExplorerExecutable({
      platform: 'win32',
      machinePaths,
      isFile: () => true,
      realPath: () => 'D:\\Users\\tester\\explorer.exe',
    })).toThrow('符号链接或目录联接')
  })

  it('builds a shell-free plan with a trusted environment and exact target', () => {
    const url = 'https://xm.solov.cc/keys?from=manager'
    const plan = buildWindowsShellLaunchPlan(
      'url',
      url,
      'D:\\Windows\\explorer.exe',
      {
        PATH: 'D:\\Users\\tester\\bin',
        NODE_OPTIONS: '--require=D:\\Users\\tester\\payload.js',
      },
      machinePaths,
    )

    expect(plan).toMatchObject({
      executable: 'D:\\Windows\\explorer.exe',
      argv: [url],
      cwd: 'D:\\Windows',
      windowsHide: false,
    })
    expect(plan.env.PATH).not.toContain('D:\\Users\\tester')
    expect(plan.env.NODE_OPTIONS).toBeUndefined()
  })

  it('routes Windows HTTPS URLs and directories through Explorer', async () => {
    const plans: WindowsShellLaunchPlan[] = []
    const fallbackShell = {
      openExternal: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
    }
    const launcher = createExternalShellLauncher({
      platform: 'win32',
      machinePaths,
      isFile: () => true,
      realPath: (candidate) => candidate,
      fallbackShell,
      inspectTarget: async () => undefined,
      launchWindowsPlan: async (plan) => { plans.push(plan) },
    })

    await launcher.openExternal('https://xm.solov.cc')
    await launcher.openPath('D:\\ProgramData\\XingMangAI\\logs')

    expect(plans.map((plan) => plan.argv)).toEqual([
      ['https://xm.solov.cc'],
      ['D:\\ProgramData\\XingMangAI\\logs'],
    ])
    expect(fallbackShell.openExternal).not.toHaveBeenCalled()
    expect(fallbackShell.openPath).not.toHaveBeenCalled()
  })

  describe('starting Explorer', () => {
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' })
    const denied = Object.assign(new Error('denied'), { code: 'EPERM' })

    beforeEach(() => {
      started.spawn.mockReset().mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
        queueMicrotask(() => child.emit('spawn'))
        return child
      })
    })

    function createLauncher(inspectTarget: (target: string) => Promise<void> = async () => undefined) {
      return createExternalShellLauncher({
        platform: 'win32',
        machinePaths,
        isFile: () => true,
        realPath: (candidate) => candidate,
        env: { PATH: 'D:\\Users\\tester\\bin', NODE_OPTIONS: '--require=D:\\Users\\tester\\payload.js' },
        inspectTarget,
      })
    }

    // Asking for a hidden window hides the folder the customer asked for: Explorer passes the request on to
    // the window that it opens. Showing it is safe because nothing else about the start changes. It is still
    // the one Explorer of the trusted SystemRoot, a program without a console to flash up, given a single
    // argument that no shell gets to read, in an environment without the variables that load foreign code.
    it.each([
      ['a folder', 'D:\\ProgramData\\XingMangAI\\logs'],
      ['a file', 'D:\\作品\\xingmang-1.mp4'],
      ['a name that a shell would take for a command', 'D:\\作品\\a&calc.exe'],
      ['a page', 'https://xm.solov.cc/keys?from=manager'],
    ])('shows the window that opens for %s', async (_name, target) => {
      const launcher = createLauncher()
      await (target.startsWith('https:') ? launcher.openExternal(target) : launcher.openPath(target))
      expect(started.spawn).toHaveBeenCalledExactlyOnceWith('D:\\Windows\\explorer.exe', [target], {
        cwd: 'D:\\Windows', env: expect.any(Object), shell: false, detached: true, stdio: 'ignore', windowsHide: false,
      })
      const { env } = started.spawn.mock.calls[0][2]
      expect(env.PATH).not.toContain('D:\\Users\\tester')
      expect(env).not.toHaveProperty('NODE_OPTIONS')
    })

    it.each([
      ['is gone', missing, '没有找到要打开的位置，可能已被移走或删除'],
      ['may not be read', denied, '没有权限打开这个位置'],
      ['cannot be read right now', new Error('device not ready'), '这个位置暂时无法打开，请稍后重试'],
    ])('says so instead of opening something else when the folder %s', async (_name, problem, message) => {
      const launcher = createLauncher(async () => { throw problem })
      await expect(launcher.openPath('D:\\作品')).rejects.toThrow(message)
      expect(started.spawn).not.toHaveBeenCalled()
    })

    it('says so when Explorer did not start', async () => {
      started.spawn.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
        queueMicrotask(() => child.emit('error', missing))
        return child
      })
      await expect(createLauncher().openPath('D:\\作品')).rejects.toThrow('Windows 资源管理器未能启动，请重试')
    })
  })

  it('uses ShellExecute for a Microsoft Store URI because Explorer does not guarantee protocol activation', async () => {
    const plans: WindowsShellLaunchPlan[] = []
    const fallbackShell = {
      openExternal: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
    }
    const launcher = createExternalShellLauncher({
      platform: 'win32',
      machinePaths,
      isFile: () => true,
      realPath: (candidate) => candidate,
      fallbackShell,
      launchWindowsPlan: async (plan) => { plans.push(plan) },
    })
    const storeUri = 'ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS'

    await launcher.openExternal(storeUri)

    expect(fallbackShell.openExternal).toHaveBeenCalledWith(storeUri)
    expect(plans).toEqual([])
  })

  it('keeps Electron shell fallback behavior on non-Windows systems', async () => {
    const fallbackShell = {
      openExternal: vi.fn(async () => undefined),
      openPath: vi.fn(async () => 'cannot open'),
    }
    const launcher = createExternalShellLauncher({ platform: 'linux', fallbackShell })

    await expect(launcher.openExternal('https://xm.solov.cc')).resolves.toBeUndefined()
    await expect(launcher.openPath('/tmp/logs')).rejects.toThrow('cannot open')
    expect(fallbackShell.openExternal).toHaveBeenCalledWith('https://xm.solov.cc')
    expect(fallbackShell.openPath).toHaveBeenCalledWith('/tmp/logs')
  })

  it('rejects relative paths and malformed URLs before launching Explorer', () => {
    expect(() => buildWindowsShellLaunchPlan(
      'path',
      'relative\\logs',
      'D:\\Windows\\explorer.exe',
      {},
      machinePaths,
    )).toThrow('绝对路径')
    expect(() => buildWindowsShellLaunchPlan(
      'url',
      'not-a-url',
      'D:\\Windows\\explorer.exe',
      {},
      machinePaths,
    )).toThrow('链接格式错误')
    expect(() => buildWindowsShellLaunchPlan(
      'url',
      'javascript:alert(1)',
      'D:\\Windows\\explorer.exe',
      {},
      machinePaths,
    )).toThrow('链接格式错误')
  })
})
