import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { installNodeRuntime, type InstallNodeRuntimeOptions, type NodeRuntimeProcessPlan } from './node-runtime'

const winget = 'D:\\Program Files\\WindowsApps\\Microsoft.DesktopAppInstaller_1.29.0.0_x64__8wekyb3d8bbwe\\winget.exe'
const signature = { status: 'Valid', subject: 'CN=OpenJS Foundation, O=OpenJS Foundation, C=US' }
const msi = new Uint8Array(1024 * 1024).fill(7)
const digest = createHash('sha256').update(msi).digest('hex')
const stopped = '当前无法继续安装 Node.js，请重新检测。'

function fixture() {
  let allowed = true
  const revoke = () => { allowed = false }
  const check = vi.fn<() => void | Promise<void>>(async () => {
    if (!allowed) throw new Error('private-account-detail')
  })
  const resolveWingetExecutable = vi.fn(async () => ({ executable: winget, reason: null }))
  const inspectInstalledNodeRuntime = vi.fn(async () => ({
    executable: 'D:\\Program Files\\nodejs\\node.exe', version: 'v22.17.0', signature,
  }))
  const runProcess = vi.fn(async (plan: NodeRuntimeProcessPlan) => {
    if (plan.executable === winget || plan.elevation === 'uac') revoke()
    return {
      executable: plan.executable, argv: [...plan.argv], exitCode: 0, signal: null,
      stdout: JSON.stringify(signature), stderr: '', outputBytes: 0, durationMs: 1,
    }
  })
  const download = vi.fn<typeof fetch>(async (input) => {
    const url = String(input)
    if (url.endsWith('/index.json')) {
      return new Response(JSON.stringify([{ version: 'v22.17.0', lts: 'Jod', files: ['win-x64-msi'] }]))
    }
    if (url.endsWith('/SHASUMS256.txt')) return new Response(`${digest}  node-v22.17.0-x64.msi\n`)
    if (url.endsWith('/node-v22.17.0-x64.msi')) return new Response(msi)
    throw new Error('Unexpected request')
  })
  const waitBeforeResume = vi.fn(async () => {})
  const stage = vi.fn(() => fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-workbench-node-')))
  const route = vi.fn()
  const progress: string[] = []
  const install = (overrides: Partial<InstallNodeRuntimeOptions> = {}) => installNodeRuntime({
    architecture: 'x64', networkRegion: 'outside-mainland-china', preferWinget: false,
    temporaryDirectoryMode: 'same-user', assertWorkbenchAllowed: check,
    withDownloadRoute: async (operation) => { route(); return operation() },
    onProgress: (event) => progress.push(event.message),
    dependencies: {
      resolveWingetExecutable, inspectInstalledNodeRuntime, runProcess, fetch: download,
      waitBeforeResume, createTemporaryDirectory: stage,
    },
    ...overrides,
  })
  async function expectStopped(overrides?: Partial<InstallNodeRuntimeOptions>) {
    const error = await install(overrides).then(() => null, (reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(error instanceof Error && error.message).toBe(stopped)
    expect(error instanceof Error && error.cause).toBeUndefined()
    expect(progress.join(' ')).not.toContain('private-account-detail')
    for (const result of stage.mock.results) {
      if (result.type === 'return') expect(fs.existsSync(await result.value)).toBe(false)
    }
  }
  return { revoke, check, resolveWingetExecutable, inspectInstalledNodeRuntime, runProcess, download,
    waitBeforeResume, stage, route, install, expectStopped }
}

describe.runIf(process.platform === 'win32')('workbench Node.js installation on Windows', () => {
  it('rejects an expired request before probing the network or staging files', async () => {
    const f = fixture()
    f.check.mockImplementationOnce(() => { throw new Error('private-account-detail') })
    const networkRegion = vi.fn(async () => 'outside-mainland-china' as const)
    await f.expectStopped({ preferWinget: true, networkRegion })
    expect(networkRegion).not.toHaveBeenCalled()
    expect(f.stage).not.toHaveBeenCalled()
    expect(f.runProcess).not.toHaveBeenCalled()
  })

  it('rechecks after resolving winget and never converts a refusal into an MSI fallback', async () => {
    const f = fixture()
    f.resolveWingetExecutable.mockImplementationOnce(async () => {
      f.revoke()
      return { executable: winget, reason: null }
    })
    await f.expectStopped({ preferWinget: true })
    expect(f.runProcess).not.toHaveBeenCalled()
    expect(f.stage).not.toHaveBeenCalled()
    expect(f.route).not.toHaveBeenCalled()
  })

  it('stops before staging or borrowing a route after winget fails for a previous account', async () => {
    const f = fixture()
    f.runProcess.mockImplementationOnce(async () => { f.revoke(); throw new Error('winget failed') })
    await f.expectStopped({ preferWinget: true })
    expect(f.runProcess).toHaveBeenCalledTimes(1)
    expect(f.stage).not.toHaveBeenCalled()
    expect(f.route).not.toHaveBeenCalled()
    expect(f.download).not.toHaveBeenCalled()
  })

  it('checks again after staging and cleans up without borrowing a route', async () => {
    const f = fixture()
    const create = f.stage.getMockImplementation()!
    f.stage.mockImplementationOnce(async () => { f.revoke(); return create() })
    await f.expectStopped()
    expect(f.route).not.toHaveBeenCalled()
    expect(f.download).not.toHaveBeenCalled()
  })

  it('stops before probing a newly borrowed route after an account switch', async () => {
    const f = fixture()
    const networkRegion = vi.fn(async () => 'mainland-china' as const)
    f.route.mockImplementationOnce(f.revoke)
    await f.expectStopped({ networkRegion })
    expect(f.route).toHaveBeenCalledTimes(1)
    expect(networkRegion).not.toHaveBeenCalled()
    expect(f.download).not.toHaveBeenCalled()
  })

  it.each(['index', 'checksums', 'redirect', 'source failure'])('stops before the next request after %s', async (step) => {
    const f = fixture()
    const download = f.download.getMockImplementation()!
    f.download.mockImplementation(async (input, init) => {
      if (step === 'checksums' && String(input).endsWith('index.json')) return download(input, init)
      f.revoke()
      if (step === 'source failure') throw new Error('offline')
      if (step === 'redirect') {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.npmmirror.com/binaries/node/index.json' } })
      }
      return download(input, init)
    })
    await f.expectStopped({ networkRegion: 'mainland-china' })
    expect(f.download).toHaveBeenCalledTimes(step === 'checksums' ? 2 : 1)
    expect(f.runProcess).not.toHaveBeenCalled()
  })

  it('never retries an authorization failure as an interrupted transfer', async () => {
    const f = fixture()
    const download = f.download.getMockImplementation()!
    f.download.mockImplementation(async (input, init) => {
      if (!String(input).endsWith('.msi')) return download(input, init)
      let sent = false
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return controller.error(new Error('connection lost'))
          sent = true
          controller.enqueue(msi.subarray(0, 4096))
        },
      }), { headers: { 'content-length': String(msi.byteLength) } })
    })
    f.waitBeforeResume.mockImplementationOnce(async () => f.revoke())
    await f.expectStopped()
    expect(f.waitBeforeResume).toHaveBeenCalledTimes(1)
    expect(f.download).toHaveBeenCalledTimes(3)
    expect(f.runProcess).not.toHaveBeenCalled()
  })

  it('rechecks after the final signature check before dispatching the UAC installer', async () => {
    const f = fixture()
    const run = f.runProcess.getMockImplementation()!
    f.runProcess.mockImplementation(async (plan) => {
      if (f.runProcess.mock.calls.length === 2) f.revoke()
      return run(plan)
    })
    await f.expectStopped()
    expect(f.runProcess).toHaveBeenCalledTimes(2)
    expect(f.runProcess.mock.calls.every(([plan]) => !plan.elevation)).toBe(true)
    expect(f.download).toHaveBeenCalledTimes(3)
  })

  it.each(['winget', 'msi'])('checks the owner synchronously at %s dispatch without falling back', async (method) => {
    const f = fixture()
    let expired = false
    f.check.mockImplementation(async () => {
      expired = method === 'winget' ? f.resolveWingetExecutable.mock.calls.length > 0 : f.runProcess.mock.calls.length === 2
    })
    await f.expectStopped({
      preferWinget: method === 'winget',
      assertWorkbenchCurrent: () => { if (expired) throw new Error('private-account-detail') },
    })
    expect(expired).toBe(true)
    expect(f.runProcess.mock.calls.every(([plan]) => plan.executable !== winget && !plan.elevation)).toBe(true)
    expect(f.download).toHaveBeenCalledTimes(method === 'winget' ? 0 : 3)
  })

  it('rejects a same-size MSI replacement during the last permission check without retrying', async () => {
    const f = fixture()
    f.check.mockImplementation(async () => {
      const verified = f.runProcess.mock.calls.at(-1)?.[0]
      if (f.runProcess.mock.calls.length !== 2 || !verified?.env?.XINGMANG_NODE_MSI_PATH) return
      fs.writeFileSync(verified.env.XINGMANG_NODE_MSI_PATH, new Uint8Array(msi.length).fill(9))
    })
    await expect(f.install()).rejects.toThrow('被修改')
    expect(f.runProcess.mock.calls.every(([plan]) => !plan.elevation)).toBe(true)
    expect(f.download).toHaveBeenCalledTimes(3)
  })

  it('honors cancellation during an asynchronous check', async () => {
    const f = fixture()
    const controller = new AbortController()
    f.check.mockImplementationOnce(async () => controller.abort(new Error('安装已取消')))
    await expect(f.install({ signal: controller.signal })).rejects.toThrow('安装已取消')
    expect(f.stage).not.toHaveBeenCalled()
    expect(f.download).not.toHaveBeenCalled()
    expect(f.runProcess).not.toHaveBeenCalled()
  })

  it('never exposes arbitrary guard errors or aborts the caller when permission expires', async () => {
    await fc.assert(fc.asyncProperty(fc.string(), fc.boolean(), async (message, preferWinget) => {
      const f = fixture()
      const controller = new AbortController()
      f.check.mockRejectedValueOnce(new Error(message))
      await f.expectStopped({ preferWinget, signal: controller.signal })
      expect(controller.signal.aborted).toBe(false)
      expect(f.resolveWingetExecutable).not.toHaveBeenCalled()
      expect(f.stage).not.toHaveBeenCalled()
      expect(f.download).not.toHaveBeenCalled()
    }))
  })

  it.each(['winget', 'msi'])('keeps verification and never tests for absence after %s succeeds', async (method) => {
    const f = fixture()
    await expect(f.install({ preferWinget: method === 'winget' })).resolves.toMatchObject({ method })
    expect(f.check).toHaveBeenCalled()
    if (method === 'winget') {
      expect(f.inspectInstalledNodeRuntime).toHaveBeenCalledTimes(1)
      expect(f.runProcess.mock.calls[0][0]).toMatchObject({ executable: winget, trustedOnly: false })
      expect(f.download).not.toHaveBeenCalled()
    } else {
      expect(f.runProcess).toHaveBeenCalledTimes(3)
      expect(f.runProcess.mock.calls[2][0]).toMatchObject({ elevation: 'uac', integritySha256: digest })
    }
  })
})
