import path from 'node:path'
import { isRecord } from '../input-guards'
import { installTargetCodes } from '../install-failure-codes'
import type { RealmAccountOwner } from '../realm-account'
import { realmStorageScope } from '../realm-account-vault'
import { ensureSafeDataDirectory, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { ProblemChange, ProblemIdentity } from './types'

type Tool = Exclude<ProblemIdentity['target'], 'app'>
type Warning = 'baseline-read' | 'baseline-write' | 'baseline-clear'

const label = '工具正常状态记录'
const fields = ['version', 'location', 'language', 'endpoint', 'store'] as const satisfies readonly ProblemChange[]
const locations = ['managed', 'system', 'user', 'store', 'other'] as const
const languages = ['zh-CN', 'zh-TW', 'en', 'system', 'other'] as const
const endpoints = ['solov:primary', 'solov:direct', 'solov-api:primary', 'solov-api:direct', 'official', 'custom', 'none'] as const

/** 只传本次操作已经确认的类别。没查到就留空，不能把未知当作其他、未配置或商店不可用。 */
export interface ProblemBaselineFacts {
  readonly version?: string | null
  readonly location?: typeof locations[number] | null
  readonly language?: typeof languages[number] | null
  readonly endpoint?: typeof endpoints[number] | null
  readonly store?: boolean | null
}

interface Baseline {
  readonly scope: string
  readonly tools: Map<Tool, ProblemBaselineFacts>
  writable: boolean
  saved?: string
}

interface ProblemBaselineSession {
  recordSuccess(tool: Tool, facts: ProblemBaselineFacts): Promise<void>
  changesOnFailure(tool: Tool, facts: ProblemBaselineFacts): Promise<ProblemChange[]>
}

function isTool(value: unknown): value is Tool {
  return typeof value === 'string' && value !== 'opencode' && Object.hasOwn(installTargetCodes, value)
}

// 工具输出可能把本机路径、启动参数也带回来。只接受版本号，不截取一部分猜版本。
function toolVersion(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 48) return undefined
  return /^v?([0-9]{1,8}(?:\.[0-9]{1,8}){1,3}(?:-(?:alpha|beta|rc|preview)(?:\.?[0-9]{1,8})?)?)$/.exec(value)?.[1]
}

/** 文件和现场值都逐项重建，不能把调用方传来的整份状态存下来。 */
function capture(value: unknown): ProblemBaselineFacts {
  if (!isRecord(value)) return {}
  const own = (key: ProblemChange): unknown => Object.getOwnPropertyDescriptor(value, key)?.value
  const location = own('location')
  const language = own('language')
  const endpoint = own('endpoint')
  const store = own('store')
  return {
    version: toolVersion(own('version')),
    location: locations.find((item) => item === location),
    language: languages.find((item) => item === language),
    endpoint: endpoints.find((item) => item === endpoint),
    store: typeof store === 'boolean' ? store : undefined,
  }
}

/** 每个主进程用一份。开关和包标记都允许后才 activate，操作开始时留住返回值，登出或关闭时 clear。 */
export function createProblemBaseline(directory: string, onWarning?: (code: Warning) => void) {
  const file = path.join(directory, 'problem-baseline.json')
  let active: Baseline | undefined
  let current: symbol | undefined
  let ready: Promise<void> | undefined
  let pending = Promise.resolve()

  // 清除也排在已开始的写入后面。失败只记固定分类，不能把系统错误里的文件名带到日志。
  function enqueue(code: Warning, task: () => Promise<void>): Promise<void> {
    pending = pending.then(task).catch(() => {
      try { onWarning?.(code) } catch { /* 日志故障不能影响工具。 */ }
    })
    return pending
  }

  async function restore(state: Baseline) {
    const content = await readSafeUtf8File(file, label, 8 * 1024)
    if (active !== state) return
    if (content !== null) {
      const saved: unknown = JSON.parse(content)
      // 不识别的版本只用内存，保留新版写的原件。
      if (!isRecord(saved) || saved.schema !== 1 || !isRecord(saved.tools)) return
      if (saved.scope !== state.scope) {
        await removeSafeDataFile(file, label)
      } else {
        for (const [tool, facts] of Object.entries(saved.tools)) {
          if (isTool(tool)) state.tools.set(tool, capture(facts))
        }
        state.saved = content
      }
    }
    state.writable = true
  }

  function clear(): Promise<void> {
    current = undefined
    if (active) {
      active.tools.clear()
      active.saved = undefined
      active = undefined
    }
    // 即使清除失败，本次运行也不能再从磁盘读回关闭前的记录。
    ready = enqueue('baseline-clear', () => removeSafeDataFile(file, label))
    return ready
  }

  function activate(owner: RealmAccountOwner): ProblemBaselineSession {
    let scope: string
    try {
      scope = realmStorageScope(owner)
    } catch {
      const cleared = clear()
      return { recordSuccess: () => cleared, changesOnFailure: async () => [] }
    }
    if (active && active.scope !== scope) void clear()
    // 只有进程第一次启用时才读盘。切换账号和重新启用都从空记录开始。
    if (!active) active = { scope, tools: new Map(), writable: ready !== undefined }
    const state = active
    const session = Symbol()
    current = session
    ready ??= enqueue('baseline-read', () => restore(state))

    async function recordSuccess(tool: Tool, facts: ProblemBaselineFacts): Promise<void> {
      if (current !== session || !isTool(tool)) return
      const observed = capture(facts)
      await ready
      if (current !== session) return
      if (!state.tools.has(tool) && fields.every((key) => observed[key] == null)) return
      // 缺少的字段不沿用更早时的值，否则会把两次成功拼成一次。
      state.tools.set(tool, observed)
      if (!state.writable) return
      await enqueue('baseline-write', async () => {
        if (active !== state) return
        const content = JSON.stringify({ schema: 1, scope, tools: Object.fromEntries(state.tools) })
        if (content === state.saved) return
        ensureSafeDataDirectory(directory, label)
        await writeAtomicSafeUtf8File(file, content, label)
        if (active === state) state.saved = content
      })
    }

    async function changesOnFailure(tool: Tool, facts: ProblemBaselineFacts): Promise<ProblemChange[]> {
      if (current !== session || !isTool(tool)) return []
      const observed = capture(facts)
      await ready
      if (current !== session) return []
      const last = state.tools.get(tool)
      return fields.filter((key) => last?.[key] != null && observed[key] != null && last[key] !== observed[key])
    }

    return { recordSuccess, changesOnFailure }
  }

  return { activate, clear }
}
