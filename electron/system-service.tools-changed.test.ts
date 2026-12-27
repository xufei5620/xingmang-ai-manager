import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from './app-settings'
import { inspectHarnessInstallation, resolveHarnessNodeBinary } from './harness-install'
import { createSystemService } from './system-service'

// 装 DeepSeek 不经过命令行工具那条路。这里只看「装好以后有没有说一声」，不碰真的安装。
vi.mock('./harness-install', () => ({
  ensureHarnessInstallation: vi.fn(),
  inspectHarnessInstallation: vi.fn(),
  resolveHarnessNodeBinary: vi.fn(),
  resolveHarnessNpmCli: vi.fn(),
}))
vi.mock('./harness-node-version', () => ({ supportsHarnessNode: () => true }))

const directories: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

function createFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-tools-changed-')))
  directories.push(root)
  // 只当地址用，这里没有东西会往里写。
  vi.stubEnv('HOME', '/fixture/home')
  vi.stubEnv('XDG_DATA_HOME', undefined)
  vi.mocked(resolveHarnessNodeBinary).mockImplementation(async (candidate) => candidate)
  vi.mocked(inspectHarnessInstallation).mockResolvedValue({ version: '0.3.0-rc.4', entrypoint: path.join(root, 'bin.js') })
  const service = createSystemService(new AppSettingsStore(path.join(root, 'settings.json'), root), {
    platform: 'linux', windowsExecutionMode: 'same-user', managerDataDirectory: root,
    providerRoots: { userHome: path.join(root, 'home'), codexHome: path.join(root, 'codex') },
    findExecutable: async (command) => command === 'node' ? process.execPath : null,
  })
  const changed = vi.fn()
  service.subscribeToolsChanged!(changed)
  const work = { signal: new AbortController().signal, run: <T>(operation: () => Promise<T>) => operation(), isCurrent: () => true }
  return { service, changed, work, target: { isDestroyed: () => false, send: vi.fn() } }
}

describe('installing DeepSeek', () => {
  it('tells every page that is listening, whichever page started it', async () => {
    const { service, changed, work, target } = createFixture()
    await service.harnessRuntime.install(work, target)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('tells them after a failure too, because the runtime may be in place by then', async () => {
    const { service, changed, work, target } = createFixture()
    vi.mocked(inspectHarnessInstallation).mockRejectedValue(new Error('disk is gone'))
    await expect(service.harnessRuntime.install(work, target)).rejects.toThrow('disk is gone')
    expect(changed).toHaveBeenCalledTimes(1)
  })
})
