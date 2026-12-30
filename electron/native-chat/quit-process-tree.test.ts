import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { spawnCodexAppServer } from '../codex-remote-process'
import { spawnClaudeStreamClient } from './claude/stream-client'
import { forceStopNativeChatProcesses, resumeNativeChatProcesses } from './quit-processes'

// Both writers have the same executable. Only the one started by the chat
// tool belongs to this session. They self-expire even if the test crashes.
const writer = `
  const fs = require('node:fs')
  process.on('SIGTERM', () => {})
  setInterval(() => {
    // Do not recreate a file removed during fixture cleanup.
    try {
      fs.writeFileSync(process.argv[1], 'x', { flag: fs.constants.O_WRONLY | fs.constants.O_APPEND })
    } catch (error) {
      if (error.code === 'ENOENT') process.exit(0)
      throw error
    }
  }, 25)
  setTimeout(() => process.exit(0), 15000)
`

const tool = `
  const { spawn } = require('node:child_process')
  const child = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], {
    // On Windows a plain Node child otherwise dies with libuv's own job,
    // hiding the case where the tool leaves a standalone worker behind.
    detached: process.platform === 'win32',
    stdio: process.argv[3] === 'inherit' ? ['ignore', 'inherit', 'inherit'] : 'ignore',
    windowsHide: true,
  })
  child.unref()
  process.stdin.resume()
  process.stdin.on('end', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
  setTimeout(() => process.exit(1), 15000)
`

describe('native chat process tree ownership', () => {
  it.each(['Claude', 'Codex', 'Claude with inherited pipes'])('stops the remaining %s writer when the leader exits first', async (mode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-quit-tree-'))
    const owned = path.join(dir, 'chat')
    const other = path.join(dir, 'unrelated')
    fs.writeFileSync(owned, '')
    fs.writeFileSync(other, '')
    const env = { SystemRoot: process.env.SystemRoot }
    const control = spawn(process.execPath, ['-e', writer, other], { env, windowsHide: true, stdio: 'ignore' })
    const controlExit = once(control, 'exit')
    try {
      const inherited = mode === 'Claude with inherited pipes'
      const argv = ['-e', tool, writer, owned, inherited ? 'inherit' : 'ignore']
      let close: () => Promise<void>
      if (mode === 'Codex') {
        const server = await spawnCodexAppServer({
          env,
          detachedProcessGroup: process.platform !== 'win32',
          resolveCommand: async () => ({ executable: process.execPath, argv }),
        })
        close = () => new Promise<void>((resolve) => {
          server.on('exit', () => resolve())
          server.stdin.end()
        })
      } else {
        const client = await spawnClaudeStreamClient({
          resolvedCommand: { executable: process.execPath, baseArgv: argv }, args: [], env,
        })
        close = () => inherited && process.platform !== 'win32' ? client.forceKill() : client.close()
      }
      await vi.waitFor(() => {
        expect(fs.statSync(owned).size).toBeGreaterThan(1)
        expect(fs.statSync(other).size).toBeGreaterThan(1)
      }, { timeout: 5_000 })
      await close()
      await forceStopNativeChatProcesses()
      fs.writeFileSync(owned, 'saved')
      const before = fs.statSync(other).size
      await delay(300)
      expect(fs.readFileSync(owned, 'utf8')).toBe('saved')
      expect(fs.statSync(other).size).toBeGreaterThan(before)
    } finally {
      control.kill('SIGKILL')
      await controlExit
      await forceStopNativeChatProcesses()
      resumeNativeChatProcesses()
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
})
