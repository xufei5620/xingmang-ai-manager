import { describe, expect, it, vi } from 'vitest'
import type { SystemSnapshot } from '../../../../electron/ipc-contract'
import { platformCapabilitiesFor } from '../../../../electron/platform-capabilities'
import { cliInstallStageLabel, cliNeedsNodeRuntime, cliNeedsNodeToRun, cliRuntimeBlockMessage, nodeRuntimeReady, planCliInstall, prepareSharedRuntime, runtimeStageFailureMessage } from './runtime-readiness'

const base = { installed: true, version: '1.0.0', path: null, installDirectory: null }

function runtime(node: Partial<SystemSnapshot['runtime']['node']>, npm: Partial<SystemSnapshot['runtime']['npm']> = {}): SystemSnapshot['runtime'] {
  return {
    node: { ...base, version: 'v22.0.0', tooOld: false, versionStatus: 'supported', ...node },
    npm: { ...base, version: '10.0.0', ...npm },
    python: { ...base, version: '3.12.0' },
    git: { ...base, version: '2.43.0' },
  }
}

describe('nodeRuntimeReady', () => {
  it('accepts a supported Node with npm present', () => {
    expect(nodeRuntimeReady(runtime({}))).toBe(true)
    expect(cliRuntimeBlockMessage(runtime({}))).toBeNull()
  })

  it('rejects a version the scan could not read, which reports tooOld as false', () => {
    const unreadable = runtime({ version: 'nodejs custom build', tooOld: false, versionStatus: 'unknown' })
    expect(nodeRuntimeReady(unreadable)).toBe(false)
    expect(cliRuntimeBlockMessage(unreadable)).toContain('版本无法识别')
  })

  it('rejects a version below the supported floor', () => {
    const old = runtime({ version: 'v18.20.0', tooOld: true, versionStatus: 'too-old' })
    expect(nodeRuntimeReady(old)).toBe(false)
    expect(cliRuntimeBlockMessage(old)).toContain('版本过低')
    expect(cliRuntimeBlockMessage(old)).toContain('v18.20.0')
  })

  it('rejects a missing Node or a missing npm before it looks at the version', () => {
    expect(nodeRuntimeReady(runtime({ installed: false, version: null, versionStatus: 'unknown' }))).toBe(false)
    expect(cliRuntimeBlockMessage(runtime({ installed: false, version: null, versionStatus: 'unknown' }))).toContain('请先准备 Node.js 运行环境')
    expect(nodeRuntimeReady(runtime({}, { installed: false, version: null }))).toBe(false)
    expect(cliRuntimeBlockMessage(runtime({}, { installed: false, version: null }))).toContain('请先准备 Node.js 运行环境')
  })

  it('stays ready when an older snapshot carries no versionStatus at all', () => {
    expect(nodeRuntimeReady(runtime({ versionStatus: undefined }))).toBe(true)
  })

  it('no longer tells the user about PATH or LTS', () => {
    const unreadable = runtime({ version: 'nodejs custom build', tooOld: false, versionStatus: 'unknown' })
    expect(cliRuntimeBlockMessage(unreadable)).not.toMatch(/PATH|LTS/)
  })
})

describe('planCliInstall', () => {
  const managed = { nodeInstall: 'managed' } as const
  const external = { nodeInstall: 'external' } as const
  const missingNode = runtime({ installed: false, version: null, versionStatus: 'unknown' })

  it('installs straight away when everything is ready', () => {
    expect(planCliInstall({ runtime: runtime({}), ...managed })).toEqual({ prepare: [], blocked: null })
  })

  it('folds a missing, too old or unreadable Node into the same install where the app can install it', () => {
    expect(planCliInstall({ runtime: missingNode, ...managed })).toEqual({ prepare: ['node'], blocked: null })
    expect(planCliInstall({ runtime: runtime({ tooOld: true, versionStatus: 'too-old' }), ...managed })).toEqual({ prepare: ['node'], blocked: null })
    expect(planCliInstall({ runtime: runtime({ versionStatus: 'unknown' }), ...managed })).toEqual({ prepare: ['node'], blocked: null })
  })

  it('skips Node for a tool that does not need it', () => {
    expect(planCliInstall({ runtime: missingNode, needsNode: false, ...managed })).toEqual({ prepare: [], blocked: null })
    expect(planCliInstall({ runtime: missingNode, needsNode: false, ...external })).toEqual({ prepare: [], blocked: null })
    expect(planCliInstall({ runtime: missingNode, needsNode: true, ...managed })).toEqual({ prepare: ['node'], blocked: null })
  })

  it('still blocks where the app cannot install the runtime, and says which step', () => {
    expect(planCliInstall({ runtime: missingNode, ...external })).toEqual({ prepare: [], blocked: '请先准备 Node.js 运行环境，再安装命令行工具。' })
    expect(planCliInstall({ runtime: missingNode, nodeInstall: undefined }).blocked).toContain('Node.js')
  })
})

describe('cliNeedsNodeRuntime', () => {
  it('reads the platform table and treats a missing table as needing Node', () => {
    const windows = platformCapabilitiesFor('win32', 'x64')
    expect(cliNeedsNodeRuntime(windows, 'grok')).toBe(false)
    expect(cliNeedsNodeRuntime(windows, 'claude')).toBe(true)
    expect(cliNeedsNodeRuntime(platformCapabilitiesFor('darwin', 'arm64'), 'grok')).toBe(true)
    expect(cliNeedsNodeRuntime({}, 'grok')).toBe(true)
    expect(cliNeedsNodeRuntime(null, 'grok')).toBe(true)
  })
})

// 接手 #2375 的 F3：官方安装器装好的 Claude Code、Codex CLI 是独立程序，现在用它不用 Node.js；装、更新照旧按平台那张表。
describe('cliNeedsNodeToRun', () => {
  const windows = platformCapabilitiesFor('win32', 'x64')
  it('does not ask for Node to use a Claude Code or Codex CLI from the official installer', () => {
    expect(cliNeedsNodeToRun(windows, 'claude', { installed: true, installSource: 'native' })).toBe(false)
    expect(cliNeedsNodeToRun(windows, 'codex', { installed: true, installSource: 'native' })).toBe(false)
  })
  it('keeps asking where the install came from npm, from elsewhere, or is not there yet', () => {
    expect(cliNeedsNodeToRun(windows, 'claude', { installed: true, installSource: 'npm' })).toBe(true)
    expect(cliNeedsNodeToRun(windows, 'claude', { installed: true, installSource: 'path' })).toBe(true)
    expect(cliNeedsNodeToRun(windows, 'claude', { installed: true })).toBe(true)
    expect(cliNeedsNodeToRun(windows, 'codex', { installed: false, installSource: 'native' })).toBe(true)
    expect(cliNeedsNodeToRun(windows, 'claude', null)).toBe(true)
  })
  it('falls back to the platform table for the other tools', () => {
    expect(cliNeedsNodeToRun(windows, 'grok', { installed: false })).toBe(false)
    expect(cliNeedsNodeToRun(platformCapabilitiesFor('darwin', 'arm64'), 'grok', { installed: true, installSource: 'native' })).toBe(true)
  })
})

describe('missing Python', () => {
  // 要 Python 的只有已下线的 Gemini CLI：在用的命令行工具缺 Python 时既不先装它，也不拦着。
  it('starts a command-line install without Python on every platform, neither installing it first nor blocking', () => {
    const withoutPython = { ...runtime({}), python: { installed: false, version: null, path: null, installDirectory: null } }
    for (const [platform, architecture] of [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64']] as const) {
      const capabilities = platformCapabilitiesFor(platform, architecture)
      expect(planCliInstall({
        runtime: withoutPython,
        nodeInstall: capabilities.nodeRuntimeInstall,
      })).toEqual({ prepare: [], blocked: null })
    }
  })
})

describe('install stage wording', () => {
  it('numbers each stage out of the whole install', () => {
    expect(cliInstallStageLabel('node', 0, 2, 'Claude Code')).toBe('正在准备 Node.js 运行环境（1/2）')
    expect(cliInstallStageLabel('tool', 1, 2, 'Claude Code')).toBe('正在安装 Claude Code（2/2）')
  })

  it('says the runtime failed and the tool never started, keeping the raw cause for classification', () => {
    const message = runtimeStageFailureMessage('node', 'Claude Code', 'ETIMEDOUT registry.npmmirror.com')
    expect(message).toMatch(/^Node\.js 运行环境安装失败，Claude Code 尚未开始安装。/)
    expect(message).toContain('ETIMEDOUT')
  })

  it('keeps the Electron IPC wrapper out of the middle of the sentence', () => {
    // 拼进句子中间以后，上屏前的 errorMessage 只剥开头，剥不到这里。
    const rejected = new Error("Error invoking remote method 'runtime:install-node': Error: Node.js 自动安装失败：下载安装包时网络不通。检查网络后再点「重试」。")
    expect(runtimeStageFailureMessage('node', 'Claude Code', rejected))
      .toBe('Node.js 运行环境安装失败，Claude Code 尚未开始安装。Node.js 自动安装失败：下载安装包时网络不通。检查网络后再点「重试」。')
  })
})

describe('prepareSharedRuntime', () => {
  // 同首页 toolbox.run：一把按运行环境记的锁，占着时直接回 false。
  function lockedRunner() {
    let held = false
    return async (work: () => Promise<void>) => {
      if (held) return false
      held = true
      try { await work() } finally { held = false }
      return true
    }
  }

  it('runs the preparation itself when the runtime is free', async () => {
    const prepare = vi.fn(async () => 'installed')
    await expect(prepareSharedRuntime(lockedRunner(), prepare)).resolves.toBe('installed')
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('waits for the install already running instead of failing the second tool (BF3)', async () => {
    // 主进程按 runtime:node 一个键排队：装完之前再要一次，拿到的是同一次安装。
    let finish!: (value: string) => void
    let inFlight: Promise<string> | null = null
    const installs: number[] = []
    function prepare() {
      inFlight ??= new Promise<string>((resolve) => { installs.push(1); finish = resolve })
      return inFlight
    }
    const claim = lockedRunner()
    const first = prepareSharedRuntime(claim, prepare)
    const second = prepareSharedRuntime(claim, prepare)
    let secondSettled = false
    void second.then(() => { secondSettled = true }, () => { secondSettled = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(secondSettled).toBe(false)
    finish('installed')
    await expect(first).resolves.toBe('installed')
    await expect(second).resolves.toBe('installed')
    expect(installs).toHaveLength(1)
  })

  it('hands the shared install failure to the waiting tool too', async () => {
    let fail!: (error: Error) => void
    let inFlight: Promise<string> | null = null
    function prepare() {
      inFlight ??= new Promise<string>((_resolve, reject) => { fail = reject })
      return inFlight
    }
    const claim = lockedRunner()
    const first = prepareSharedRuntime(claim, prepare)
    const second = prepareSharedRuntime(claim, prepare)
    fail(new Error('下载 Node.js 时 ETIMEDOUT'))
    await expect(first).rejects.toThrow('ETIMEDOUT')
    await expect(second).rejects.toThrow('ETIMEDOUT')
  })
})
