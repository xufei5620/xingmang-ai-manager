import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { ProjectWriters } from './quit-processes'

const run = promisify(execFile)
const options = { timeout: 400, maxBuffer: 512 * 1024, env: { LC_ALL: 'C' } }

interface Writer {
  pid: number
  identity: string
  files: Map<string, bigint>
}

function groupSurvives(leader: number): boolean {
  // Never adopt a group after its numeric id has acquired a new leader.
  try {
    process.kill(leader, 0)
    return false
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') return false
  }
  try {
    return process.kill(-leader, 0)
  } catch {
    return false
  }
}

function parseWriters(output: string, leader: number, project: string): Writer[] {
  const candidates: Writer[] = []
  let worker: Writer | undefined
  for (const row of output.split('\0\n')) {
    const fields = new Map(row.split('\0').map(part => [part[0], part.slice(1)]))
    if (row.startsWith('p')) {
      const pid = Number(fields.get('p'))
      worker = undefined
      if (fields.get('g') !== String(leader) || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || pid === leader) continue
      if (!/^(?:node|bun|deno|python[0-9.]*)$/i.test(fields.get('c') ?? '')) continue
      worker = { pid, identity: '', files: new Map() }
      candidates.push(worker)
      continue
    }
    if (!worker) continue
    const name = fields.get('n') ?? ''
    const fd = fields.get('f') ?? ''
    const kind = fields.get('t')
    // Leave terminals, desktop clients and their helpers alone. In
    // particular X11 and Wayland clients keep a display socket open.
    if ((kind === 'CHR' && name !== '/dev/null') || (kind === 'unix' && !/^[012]$/.test(fd))
      || /\/(?:[^/]+\.app|AppKit\.framework|lib(?:X11|wayland-client|gtk))\b/i.test(name)) {
      worker.files.clear()
      worker = undefined
      continue
    }
    const offset = fields.get('o')
    if (kind !== 'REG' || !/^\d+$/.test(fd) || fields.get('a') !== 'w' || !fields.has('i')) continue
    if (!name.startsWith(project) || !offset || !/^0t?\d+$/.test(offset)) continue
    worker.files.set(fd + '/' + fields.get('i') + '/' + name, BigInt(offset.replace(/^0t/, '')))
  }
  return candidates.filter(writer => writer.files.size > 0)
}

async function inspect(leader: number, project: string): Promise<Writer[]> {
  if (!groupSurvives(leader)) return []
  const mac = process.platform === 'darwin'
  const { stdout } = await run(mac ? '/usr/sbin/lsof' : '/usr/bin/lsof',
    ['-nP', '-a', '-g', String(leader), '-F0pcgftanio'], options)
  const writers = parseWriters(stdout, leader, project)
  if (!writers.length || writers.length > 32) return []
  const ids = writers.map(w => w.pid).join(',')
  const [ps, apps] = await Promise.all([
    run('/bin/ps', ['-p', ids, '-o', 'pid=,pgid=,tty=,lstart=,comm='], options),
    mac ? run('/usr/bin/lsappinfo', ['list'], options) : undefined,
  ])
  const registered = new Set(Array.from(apps?.stdout.matchAll(/\bpid\s*=\s*(\d+)\b/gi) ?? [], m => Number(m[1])))
  if (mac && !registered.size) return []
  for (const line of ps.stdout.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+\?{1,2}\s+(.+)$/u.exec(line)
    if (!match || Number(match[2]) !== leader || registered.has(Number(match[1]))) continue
    const writer = writers.find(w => w.pid === Number(match[1]))
    if (writer && /(?:^|[ /])(?:node|bun|deno|python[0-9.]*)$/i.test(match[3])) writer.identity = match[3]
  }
  return writers.filter(w => w.identity)
}

export function trackPosixWriters(leader: number, cwd: string): ProjectWriters | undefined {
  if (cwd === '/' || !groupSurvives(leader)) return
  let project: string
  try {
    const resolved = realpathSync.native(cwd)
    if (resolved === '/') return
    project = resolved + path.sep
  } catch {
    return
  }
  // Take ownership evidence when the tool exits, before another conversation
  // can start. Conversation completion itself must never signal a descendant.
  const started = performance.now()
  const original = inspect(leader, project).catch(() => [])
  return {
    active: () => groupSurvives(leader),
    async stopWriters() {
      const workers = await original
      if (!workers.length) return
      const before = performance.now() - started < 400 ? workers : await inspect(leader, project)
      await delay(100)
      const after = await inspect(leader, project)
      for (const worker of after) {
        const same = (w: Writer) => w.pid === worker.pid && w.identity === worker.identity
        const first = before.find(same)
        if (!first || !workers.some(same) || !groupSurvives(leader)) continue
        if (![...worker.files].some(([id, offset]) => offset > (first.files.get(id) ?? offset))) continue
        try {
          process.kill(worker.pid, 'SIGKILL')
        } catch {
          // The writer may already have exited. Never signal a group.
        }
      }
    },
    dispose() {},
  }
}
