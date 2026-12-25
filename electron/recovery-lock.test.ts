import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildSync } from 'esbuild'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tryRecoveryLock } from './recovery-lock'

let root: string
let file: string
const releases: Array<() => void> = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xingmang-recovery-lock-'))
  file = path.join(root, '.inbox.lock')
})

afterEach(() => {
  for (const release of releases.splice(0)) release()
  fs.rmSync(root, { recursive: true, force: true })
})

function acquire(target: string): () => void {
  const release = tryRecoveryLock(target)
  if (!release) throw new Error('Expected lock to be available')
  releases.push(release)
  return release
}

describe('recovery system locks', () => {
  it('keeps independent locks and an empty stable file across idempotent releases', () => {
    const first = acquire(file)
    const inode = fs.lstatSync(file, { bigint: true }).ino
    expect(tryRecoveryLock(file)).toBeNull()
    acquire(path.join(root, '.canvas.lock'))()
    acquire(path.join(root, `${randomUUID()}.lock`))()
    first()
    const second = acquire(file)
    first()
    expect(tryRecoveryLock(file)).toBeNull()
    second()
    expect(fs.lstatSync(file, { bigint: true })).toMatchObject({ ino: inode, size: 0n })
    expect(fs.readdirSync(root)).toHaveLength(3)
  })

  it('excludes a second process even on an old file and immediately recovers after a kill', async () => {
    const entry = path.join(root, 'peer.cjs')
    buildSync({
      entryPoints: ['electron/recovery-lock.ts'], bundle: true, platform: 'node', outfile: entry,
      mainFields: ['module', 'main'], // jsonc-parser's UMD build uses dynamic relative imports.
    })
    fs.writeFileSync(file, '')
    fs.utimesSync(file, 1, 1)
    const release = acquire(file)
    expect(tryRecoveryLock(file)).toBeNull()
    const peer = spawn(process.execPath, ['-e', `
      const { tryRecoveryLock } = require(process.argv[1])
      let release
      process.on('message', () => {
        release = tryRecoveryLock(process.argv[2])
        process.send(Boolean(release))
      })
    `, entry, file], { windowsHide: true, timeout: 15_000, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const exited = once(peer, 'exit')
    async function attempt() {
      const result = once(peer, 'message')
      peer.send('try')
      return (await Promise.race([result, exited]))[0]
    }
    try {
      expect(await attempt()).toBe(false)
      release()
      expect(await attempt()).toBe(true)
      expect(tryRecoveryLock(file)).toBeNull()
    } finally {
      peer.kill('SIGKILL')
      await exited
    }
    acquire(file)()
    expect(fs.statSync(file).size).toBe(0)
  })

  it.each(['-journal', '-wal', '-shm'])('rejects a pre-existing %s before SQLite can touch it', suffix => {
    fs.writeFileSync(file + suffix, 'untouched')
    expect(() => tryRecoveryLock(file)).toThrow()
    expect(fs.readFileSync(file + suffix, 'utf8')).toBe('untouched')
  })

  it('never opens nonempty files as databases, with random inputs', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 256 }), bytes => {
      fs.writeFileSync(file, bytes)
      expect(() => tryRecoveryLock(file)).toThrow()
      expect(fs.readFileSync(file)).toEqual(Buffer.from(bytes))
    }), { numRuns: 20 })
  })

  it('throws for missing parents, directories, hard links and redirected parents', () => {
    expect(() => tryRecoveryLock(path.join(root, 'missing', '.canvas.lock'))).toThrow()
    fs.mkdirSync(file)
    expect(() => tryRecoveryLock(file)).toThrow()
    const link = path.join(root, 'redirected')
    fs.symlinkSync(file, link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => tryRecoveryLock(path.join(link, '.canvas.lock'))).toThrow()
    expect(fs.readdirSync(file)).toEqual([])
    const original = path.join(root, 'original')
    const alias = path.join(root, '.canvas.lock')
    fs.writeFileSync(original, '')
    fs.linkSync(original, alias)
    expect(() => tryRecoveryLock(alias)).toThrow()
  })

  it.skipIf(process.getuid?.() === 0)('does not mistake a read-only connection for exclusive ownership', () => {
    fs.writeFileSync(file, '')
    fs.chmodSync(file, 0o444)
    try {
      expect(() => tryRecoveryLock(file)).toThrow()
    } finally {
      fs.chmodSync(file, 0o600)
    }
    acquire(file)()
  })
})
