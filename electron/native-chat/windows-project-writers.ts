import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { windowsSystemExecutable } from '../command-runner'
import type { ProjectWriters } from './quit-processes'

function loadApi() {
  // Only the exact native binding shipped with 1.0. Never search NODE_PATH
  // or let a project supply a DLL. The PSS layout below is Win64 only.
  const root = path.resolve(__dirname, '..', '..')
  const modules = path.basename(root) === 'app.asar' ? process.resourcesPath : root
  const entry = path.join(modules, 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node')
  const koffi: typeof import('koffi') = createRequire(entry)(entry)
  const kernel = koffi.load(windowsSystemExecutable('kernel32.dll'))
  const user = koffi.load(windowsSystemExecutable('user32.dll'))
  const nt = koffi.load(windowsSystemExecutable('ntdll.dll'))
  const callback = koffi.proto('int', ['void *', 'intptr_t'])
  return {
    create: kernel.func('void * CreateJobObjectW(void *, void *)'),
    assign: kernel.func('int AssignProcessToJobObject(void *, void *)'),
    query: kernel.func('int QueryInformationJobObject(void *, int, void *, uint32_t, void *)'),
    member: kernel.func('int IsProcessInJob(void *, void *, void *)'),
    open: kernel.func('void * OpenProcess(uint32_t, int, uint32_t)'),
    close: kernel.func('int CloseHandle(void *)'),
    image: kernel.func('int QueryFullProcessImageNameW(void *, uint32_t, void *, void *)'),
    io: kernel.func('int GetProcessIoCounters(void *, void *)'),
    windows: user.func('EnumWindows', 'int', [koffi.pointer(callback), 'intptr_t']),
    owner: user.func('uint32_t GetWindowThreadProcessId(void *, void *)'),
    gui: user.func('uint32_t GetGuiResources(void *, uint32_t)'),
    capture: kernel.func('uint32_t PssCaptureSnapshot(void *, uint32_t, uint32_t, _Out_ void **)'),
    release: kernel.func('uint32_t PssFreeSnapshot(void *, void *)'),
    marker: kernel.func('uint32_t PssWalkMarkerCreate(void *, _Out_ void **)'),
    free: kernel.func('uint32_t PssWalkMarkerFree(void *)'),
    walk: kernel.func('uint32_t PssWalkSnapshot(void *, int, void *, void *, uint32_t)'),
    self: kernel.func('void * GetCurrentProcess()')(),
    duplicate: kernel.func('int DuplicateHandle(void *, void *, void *, _Out_ void **, uint32_t, int, uint32_t)'),
    position: nt.func('int32_t NtQueryInformationFile(void *, void *, void *, uint32_t, int)'),
    fileType: kernel.func('uint32_t GetFileType(void *)'),
    fileInfo: kernel.func('int GetFileInformationByHandle(void *, void *)'),
    fileName: kernel.func('uint32_t GetFinalPathNameByHandleW(void *, void *, uint32_t, uint32_t)'),
    terminate: kernel.func('int TerminateProcess(void *, uint32_t)'),
    wait: kernel.func('uint32_t WaitForSingleObject(void *, uint32_t)'),
    decode: koffi.decode,
  }
}

type Api = ReturnType<typeof loadApi>
let cached: Api | undefined

// Load the binding before spawn: the CLI can start a helper immediately.
export function prepareWindowsWriters(platform: NodeJS.Platform): void {
  if (platform !== 'win32' || process.platform !== 'win32' || process.arch !== 'x64') return
  try {
    cached ??= loadApi()
  } catch {
    // The classic package may have no native binding.
  }
}

function members(api: Api, job: unknown): number[] {
  const list = Buffer.alloc(8 + 8 * 128)
  if (!api.query(job, 3, list, list.length, null)) return [] // JobObjectBasicProcessIdList
  const count = list.readUInt32LE(4)
  if (count !== list.readUInt32LE(0) || count > 128) return []
  return Array.from({ length: count }, (_, i) => list.readUInt32LE(8 + i * 8))
}

function headless(api: Api, job: unknown, child: unknown, pid: number): boolean {
  const member = Buffer.alloc(4)
  if (!api.member(child, job, member) || !member.readUInt32LE()) return false
  const name = Buffer.alloc(2048)
  const length = new Uint32Array([name.length / 2])
  if (!api.image(child, 0, name, length)) return false
  const exe = path.win32.basename(name.toString('utf16le', 0, length[0] * 2))
  if (!/^(?:node|bun|deno|python[0-9.]*)\.exe$/i.test(exe)) return false

  // Inspect every top-level window, including minimized and hidden ones.
  // Even a console-only process can own a USER object without a window.
  if (api.gui(child, 2)) return false
  const owner = new Uint32Array(1)
  return Boolean(api.windows((window: unknown) => {
    return api.owner(window, owner) && owner[0] !== pid ? 1 : 0
  }, 0))
}

function projectFiles(api: Api, child: unknown, project: string) {
  const snapshot = [null]
  // PSS_CAPTURE_HANDLES | PSS_CAPTURE_HANDLE_BASIC_INFORMATION. No memory,
  // command lines, environment, file contents or system-wide handle table.
  if (api.capture(child, 0x14, 0, snapshot)) return
  try {
    const cursor = [null]
    if (api.marker(null, cursor)) return
    try {
      const files = new Map<string, bigint>()
      const item = Buffer.alloc(136) // Win64 PSS_HANDLE_ENTRY
      for (let i = 0; i < 2048; i++) {
        const status = api.walk(snapshot[0], 2, cursor[0], item, item.length) // PSS_WALK_HANDLES
        if (status === 259) return files // ERROR_NO_MORE_ITEMS
        if (status) return
        // Require write or append without read access: a reader can also
        // advance its own cursor while another process grows the file.
        const access = item.readUInt32LE(28)
        if ((item.readUInt32LE(8) & 5) !== 5 || !(access & 6) || (access & 1)) continue
        const length = item.readUInt16LE(56)
        const type = api.decode(item, 64, 'void *')
        if (!type || (length !== 8 && length !== 10)) continue
        if (Buffer.from(api.decode(type, 'uint8_t', 8)).toString('utf16le') !== 'File') continue
        const file = [null]
        if (!api.duplicate(child, api.decode(item, 0, 'void *'), api.self, file, 0x80, 0, 0)) continue
        try {
          if (api.fileType(file[0]) !== 1) continue // FILE_TYPE_DISK
          const info = Buffer.alloc(52) // BY_HANDLE_FILE_INFORMATION
          if (!api.fileInfo(file[0], info) || info.readUInt32LE(0) & 0x410 || info.readUInt32LE(40) !== 1) continue
          const name = Buffer.alloc(4096)
          const n = api.fileName(file[0], name, name.length / 2, 0)
          if (!n || n >= name.length / 2) continue
          const full = name.toString('utf16le', 0, n * 2)
          if (!full.startsWith(project)) continue
          // FilePositionInformation is a read-only query on the duplicate
          // handle. File size alone would attribute a different app's writes.
          const offset = Buffer.alloc(8)
          if (api.position(file[0], Buffer.alloc(16), offset, offset.length, 14) !== 0) continue
          const key = item.readBigUInt64LE(0) + '/' + info.readUInt32LE(28) + '/' + info.readBigUInt64LE(44) + '/' + full
          files.set(key, offset.readBigInt64LE())
        } finally {
          api.close(file[0])
        }
      }
    } finally {
      api.free(cursor[0])
    }
  } finally {
    api.release(api.self, snapshot[0])
  }
}

async function stopWriter(api: Api, job: unknown, pid: number, project: string) {
  if (pid <= 1 || pid === process.pid) return
  // Keep this handle across both observations and termination. A recycled
  // numeric id, even from an earlier job listing, grants no authority.
  const child = api.open(0x101441, 0, pid) // synchronize, query, duplicate, terminate
  if (!child) return
  try {
    if (!headless(api, job, child, pid)) return
    const files = projectFiles(api, child, project)
    const before = Buffer.alloc(48)
    if (!files?.size || !api.io(child, before)) return
    await delay(120)
    const after = Buffer.alloc(48)
    if (!api.io(child, after) || after.readBigUInt64LE(32) <= before.readBigUInt64LE(32)) return
    const current = projectFiles(api, child, project)
    if (!current || ![...current].some(([id, offset]) => offset > (files.get(id) ?? offset))) return
    if (headless(api, job, child, pid) && api.terminate(child, 1)) {
      for (let i = 0; i < 10 && api.wait(child, 0) === 258; i++) await delay(10)
    }
  } finally {
    api.close(child)
  }
}

export function trackWindowsWriters(pid: number, cwd: string): ProjectWriters | undefined {
  if (process.arch !== 'x64' || !/^[a-z]:\\/i.test(cwd) || cwd.length <= 3) return
  try {
    const api = cached
    if (!api) return
    // A private membership list only. KILL_ON_JOB_CLOSE would close editors
    // and browsers too, both at normal CLI exit and when the app exits.
    const job = api.create(null, null)
    if (!job) return
    let retained = false
    try {
      const handle = api.open(0x0101, 0, pid)
      if (!handle) return
      try {
        if (!api.assign(job, handle)) return
      } finally {
        api.close(handle)
      }
      const resolved = realpathSync.native(cwd)
      if (resolved === path.parse(resolved).root) return
      const project = path.toNamespacedPath(resolved) + path.sep
      retained = true
      return {
        active: () => members(api, job).length > 0,
        async stopWriters() {
          await Promise.allSettled(members(api, job).map(id => stopWriter(api, job, id, project)))
        },
        dispose: () => { api.close(job) },
      }
    } finally {
      if (!retained) api.close(job)
    }
  } catch {
    // Some classic packages have no native binding. Stop just the CLI.
    return
  }
}
