import { ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { windowsSystemExecutable } from '../command-runner'

function loadJobApi() {
  // 1.0 already ships this binding outside app.asar. Load the exact native
  // file, never a package found by searching parent directories or NODE_PATH.
  const root = path.resolve(__dirname, '..', '..')
  const modules = path.basename(root) === 'app.asar' ? process.resourcesPath : root
  const entry = path.join(modules, 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node')
  const koffi: typeof import('koffi') = createRequire(entry)(entry)
  const kernel = koffi.load(windowsSystemExecutable('kernel32.dll'))
  return {
    create: kernel.func('void * __stdcall CreateJobObjectW(void *, void *)'),
    configure: kernel.func('int __stdcall SetInformationJobObject(void *, int, void *, uint32_t)'),
    open: kernel.func('void * __stdcall OpenProcess(uint32_t, int, uint32_t)'),
    assign: kernel.func('int __stdcall AssignProcessToJobObject(void *, void *)'),
    close: kernel.func('int __stdcall CloseHandle(void *)'),
  }
}

type JobApi = ReturnType<typeof loadJobApi>
let api: JobApi | undefined

function createChatJob() {
  api ??= loadJobApi()
  const job = api.create(null, null)
  if (!job) return
  // Win64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with two LARGE_INTEGER
  // time limits followed by LimitFlags. No breakaway and no inherited handle.
  const limits = Buffer.alloc(144)
  limits.writeUInt32LE(0x2000, 16) // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (api.configure(job, 9, limits, limits.length)) return { api, job }
  api.close(job)
}

// taskkill /T cannot find descendants after their parent exits. Bind the
// live child synchronously, before the first protocol message. The job, not a
// remembered pid or a later process list, identifies all remaining workers.
export function spawnInChatJob<T extends ChildProcess>(platform: NodeJS.Platform, launch: () => T): T {
  if (platform !== 'win32' || process.platform !== 'win32' || process.arch !== 'x64') return launch()
  let owner: ReturnType<typeof createChatJob>
  try {
    owner = createChatJob()
  } catch {
    // Classic packages without the binding retain the live-root fallback.
  }
  if (!owner) return launch()
  const { api, job } = owner
  let assigned = false
  try {
    const child = launch()
    const pid = child.pid
    if (!(child instanceof ChildProcess) || !pid || pid <= 1 || pid === process.pid
      || child.exitCode != null || child.signalCode != null) return child
    const handle = api.open(0x0101, 0, pid) // PROCESS_SET_QUOTA | PROCESS_TERMINATE
    if (!handle) return child
    try {
      assigned = Boolean(api.assign(job, handle))
    } finally {
      api.close(handle)
    }
    if (assigned) {
      const release = () => {
        child.off('exit', release)
        child.off('close', release)
        api.close(job)
      }
      child.once('exit', release)
      child.once('close', release)
    }
    return child
  } finally {
    if (!assigned) api.close(job)
  }
}
