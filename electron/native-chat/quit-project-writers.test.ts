import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { windowsSystemExecutable } from '../command-runner'
import { spawnCodexAppServer } from '../codex-remote-process'
import { spawnClaudeStreamClient } from './claude/stream-client'
import { forceStopNativeChatProcesses, resumeNativeChatProcesses } from './quit-processes'

// All three workers run the same executable in the same directory. One owns
// a real top-level window (never shown), another writes outside the project.
const worker = `
  const fs = require('node:fs')
  const [file, sentinel, binding, user32, idle] = process.argv.slice(1)
  let window, isWindow
  if (binding) {
    const user = require(binding).load(user32)
    const create = user.func('void * __stdcall CreateWindowExW(uint32_t, str16, str16, uint32_t, int, int, int, int, void *, void *, void *, void *)')
    window = create(0, 'STATIC', 'Chat window fixture', 0, 0, 0, 40, 40, null, null, null, null)
    if (!window) process.exit(2)
    isWindow = user.func('int __stdcall IsWindow(void *)')
  }
  // Another process is writing this exact file. Its growth and this
  // worker's unrelated writes do not prove this handle is in use.
  if (idle) fs.openSync(idle, 'a')
  const fd = fs.openSync(file, 'a')
  setInterval(() => {
    if (!fs.existsSync(sentinel)) process.exit(0)
    if (window && !isWindow(window)) process.exit(3)
    fs.writeSync(fd, 'x')
  }, 30)
  setTimeout(() => process.exit(0), 15000)
`

const tool = `
  const { spawn } = require('node:child_process')
  const { worker, jobs, inherit } = JSON.parse(process.argv[1])
  for (const args of jobs) {
    spawn(process.execPath, ['-e', worker, ...args], {
      detached: process.platform === 'win32', windowsHide: true,
      stdio: inherit ? ['ignore', 'inherit', 'inherit'] : 'ignore'
    }).unref()
  }
  process.stdin.resume()
  process.stdin.on('end', () => process.exit(0))
  setTimeout(() => process.exit(1), 15000)
`

describe('native chat project writers', () => {
  it.each([
    ['Claude', 'natural'], ['Codex', 'natural'], ['Claude', 'forced'], ['Codex', 'forced'],
    ['Claude', 'inherited pipes'],
  ])('preserves apps on %s %s exit and stops only the project writer on quit', async (provider, mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-chat-owner-'))
    const cwd = path.join(root, 'project')
    const owned = path.join(cwd, 'result')
    const outside = path.join(root, 'outside')
    const sentinel = path.join(root, 'running')
    const window = path.join(cwd, 'window')
    fs.mkdirSync(cwd)
    fs.writeFileSync(sentinel, '')
    const jobs = [[owned, sentinel], [outside, sentinel, '', '', process.platform === 'win32' ? window : owned]]
    if (process.platform === 'win32') {
      jobs.push([window, sentinel, path.resolve('node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node'),
        windowsSystemExecutable('user32.dll')])
    }
    const argv = ['-e', tool, JSON.stringify({ worker, jobs, inherit: mode === 'inherited pipes' })]
    const env = { SystemRoot: process.env.SystemRoot }
    try {
      let close: () => Promise<void>
      if (provider === 'Claude') {
        const client = await spawnClaudeStreamClient({
          resolvedCommand: { executable: process.execPath, baseArgv: argv }, args: [], env, cwd,
        })
        close = async () => {
          if (mode === 'inherited pipes') await client.forceKill()
          else await client.close()
          expect(client.hasExited()).toBe(true)
        }
      } else {
        const server = await spawnCodexAppServer({
          resolveCommand: async () => ({ executable: process.execPath, argv }), env, cwd,
          detachedProcessGroup: process.platform !== 'win32',
        })
        close = () => new Promise<void>((resolve) => {
          server.on('exit', () => resolve())
          server.stdin.end()
        })
      }
      const sizes = () => jobs.map(([file]) => fs.statSync(file).size)
      const expectAllRunning = async () => {
        const before = sizes()
        await vi.waitFor(() => {
          sizes().forEach((size, i) => expect(size).toBeGreaterThan(before[i]))
        }, { timeout: 5_000 })
      }
      await vi.waitFor(() => {
        for (const size of sizes()) expect(size).toBeGreaterThan(1)
      }, { timeout: 5_000 })
      if (mode !== 'forced') {
        await close()
        await expectAllRunning()
      }
      await forceStopNativeChatProcesses()
      fs.writeFileSync(owned, 'saved')
      const before = sizes()
      await delay(350)
      expect(fs.readFileSync(owned, 'utf8')).toBe('saved')
      sizes().forEach((size, i) => {
        if (i !== 0) expect(size).toBeGreaterThan(before[i])
      })
    } finally {
      fs.unlinkSync(sentinel)
      await forceStopNativeChatProcesses()
      resumeNativeChatProcesses()
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
})

// A Node host can close the OS job it created at process teardown even
// after every JS shutdown callback has returned. Exit a real host here.
const windowsHost = `
  const fs = require('node:fs')
  const ts = require('typescript')
  require.extensions['.ts'] = (module, filename) => {
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    })
    module._compile(outputText, filename)
  }
  const { spawnClaudeStreamClient } = require('./electron/native-chat/claude/stream-client.ts')
  const { spawnCodexAppServer } = require('./electron/codex-remote-process.ts')
  const { forceStopNativeChatProcesses } = require('./electron/native-chat/quit-processes.ts')
  const { setTimeout: delay } = require('node:timers/promises')
  const { cwd, tool, worker, jobs } = JSON.parse(process.argv[1])
  const env = { SystemRoot: process.env.SystemRoot }
  const args = job => ['-e', tool, JSON.stringify({ worker, jobs: [job] })]
  async function run() {
    const client = await spawnClaudeStreamClient({
      resolvedCommand: { executable: process.execPath, baseArgv: args(jobs[0]) }, args: [], env, cwd,
    })
    const server = await spawnCodexAppServer({
      resolveCommand: async () => ({ executable: process.execPath, argv: args(jobs[1]) }),
      env, cwd, detachedProcessGroup: false,
    })
    const exited = new Promise(resolve => server.on('exit', resolve))
    while (!jobs.every(([file]) => fs.existsSync(file) && fs.statSync(file).size > 1)) await delay(30)
    server.stdin.end()
    await Promise.all([client.close(), exited])
    await forceStopNativeChatProcesses()
  }
  run().then(() => process.exit(0), () => process.exit(1))
`

it.runIf(process.platform === 'win32')('keeps both interactive windows alive after the chat host process exits', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-chat-host-'))
  const sentinel = path.join(cwd, 'running')
  fs.writeFileSync(sentinel, '')
  const jobs = ['claude', 'codex'].map(name => [path.join(cwd, name), sentinel,
    path.resolve('node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node'), windowsSystemExecutable('user32.dll')])
  try {
    await promisify(execFile)(process.execPath, ['-e', windowsHost, JSON.stringify({ cwd, tool, worker, jobs })], {
      env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 12_000,
    })
    const sizes = jobs.map(([file]) => fs.statSync(file).size)
    await vi.waitFor(() => {
      jobs.forEach(([file], i) => expect(fs.statSync(file).size).toBeGreaterThan(sizes[i]))
    }, { timeout: 5_000 })
  } finally {
    fs.unlinkSync(sentinel)
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 5 })
  }
})
