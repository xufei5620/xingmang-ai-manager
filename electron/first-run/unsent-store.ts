import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { FirstRunPendingSendDraft } from '../ui-bridge/core/first-run-contract'
import { parseDraftFields, parseDraftText } from './input'

// A message sent before its tool was installed waits in this process. What it
// says is also written here, one small file for each message, so that leaving
// does not lose it. Next time it goes back to the composer and nowhere else:
// nothing in here is ever sent without another click.

const label = '等待安装的消息'
const fileNamePattern = /^pending-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/
const leftoverPattern = /^\.(pending-.+\.json)\.[0-9a-f-]{36}\.tmp$/
const maximumFiles = 20
/** 20 万个字最多占这么多，再加上技能和文件夹的编号。 */
const maximumBytes = 2 * 1024 * 1024
const attempts = 5
const attemptDelay = 20
const retryDelay = 10_000
const nothing = '{"version":1,"draft":null}\n'

export type UnsentOwner = Pick<UiAccountLease, 'siteId' | 'userId'>
export type UnsentDraft = Pick<FirstRunPendingSendDraft, 'text' | 'skillIds' | 'folderId'>

export interface UnsentMessage extends UnsentDraft {
  readonly id: string
}

export interface FirstRunUnsentStore {
  /** 上次留下的，先写的在前。正被别的程序占着的这次不给，也不动它，下次再来。 */
  read(owner: UnsentOwner): Promise<readonly UnsentMessage[]>
  /** 马上开始写，写不进去隔一会儿再写。头一次写完、或者没写成就回来。 */
  keep(owner: UnsentOwner, id: string, draft: UnsentDraft): Promise<void>
  /** 回 true 才算真的没了，下次打开不会再出来。没删成的隔一会儿再删。 */
  drop(owner: UnsentOwner, id: string): Promise<boolean>
  /** 现在强行关掉，下次还在不在。 */
  isKept(owner: UnsentOwner, id: string): boolean
  /** 退出前把没写完的写完。 */
  flush(): Promise<void>
}

interface Slot {
  readonly file: string
  /** 该写成什么样，null 是不该有。 */
  wanted: string | null
  /** 电脑里现在是什么样，undefined 是说不准。 */
  written: string | null | undefined
  writing: Promise<void>
  timer: NodeJS.Timeout | null
}

function pause(delay: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, delay) })
}

async function tryAgain<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (attempt === attempts) throw error
      await pause(attemptDelay * 2 ** attempt)
    }
  }
}

async function writeFile(file: string, content: string): Promise<void> {
  ensureSafeDataDirectory(path.dirname(file), label)
  await writeAtomicSafeUtf8File(file, content, label)
}

async function removeFile(file: string): Promise<void> {
  if (findReparseComponent(file)) throw new Error('redirected')
  try {
    await tryAgain(async () => { if (assertSafeDataFile(file, label)) await removeSafeDataFile(file, label) })
  } catch {
    // 删不掉就改成空的，一样不会再出来。
    await writeFile(file, nothing)
  }
}

function parseMessage(id: string, content: string): UnsentMessage | null {
  try {
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || value.version !== 1 || !isRecord(value.draft)) return null
    const text = parseDraftText(value.draft.text)
    const fields = parseDraftFields({ skillIds: value.draft.skillIds, folderId: value.draft.folderId })
    return text?.trim() && fields ? { id, text, skillIds: fields.skillIds ?? [], folderId: fields.folderId ?? null } : null
  } catch {
    return null
  }
}

export function createFirstRunUnsentStore(userDataDirectory: string): FirstRunUnsentStore {
  const root = resolveRelocatedPath(userDataDirectory)
  const slots = new Map<string, Slot>()

  function folderOf({ siteId, userId }: UnsentOwner): string {
    return path.join(root, 'first-run', 'unsent', siteId, `user-${userId}`)
  }

  function slotOf(owner: UnsentOwner, id: string): Slot {
    const file = path.join(folderOf(owner), `${id}.json`)
    if (!fileNamePattern.test(path.basename(file))) throw new Error('invalid message id')
    const known = slots.get(file)
    if (known) return known
    const slot: Slot = { file, wanted: null, written: undefined, writing: Promise.resolve(), timer: null }
    slots.set(file, slot)
    return slot
  }

  function settle(slot: Slot): Promise<void> {
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
    slot.writing = slot.writing.then(async () => {
      const { wanted } = slot
      if (wanted === slot.written) return
      try {
        if (wanted === null) await removeFile(slot.file)
        else await writeFile(slot.file, wanted)
        slot.written = wanted
      } catch {
        // 换名字那一步失败时，原来写的是哪一份说不准，别当成已经写好。
        slot.written = undefined
        slot.timer ??= setTimeout(() => void settle(slot), retryDelay)
        slot.timer.unref()
      }
    })
    return slot.writing
  }

  return {
    async read(owner) {
      const folder = folderOf(owner)
      const found: (UnsentMessage & { readonly time: number })[] = []
      // 退出登录又登回来的，手里这份最新，不用等它写完。
      for (const { file, wanted } of slots.values()) {
        const message = wanted === null || path.dirname(file) !== folder ? null : parseMessage(path.basename(file, '.json'), wanted)
        if (message) found.push({ ...message, time: Number.POSITIVE_INFINITY })
      }
      const names = findReparseComponent(folder) ? [] : await fs.promises.readdir(folder).catch(() => [])
      for (const name of names) {
        // 写到一半被强行关掉留下的，正式的那份还在。
        const leftover = leftoverPattern.exec(name)?.[1]
        if (leftover && !slots.has(path.join(folder, leftover))) await removeSafeDataFile(path.join(folder, name), label).catch(() => undefined)
        const file = path.join(folder, name)
        if (!fileNamePattern.test(name) || slots.has(file) || findReparseComponent(file) || found.length >= maximumFiles) continue
        try {
          const content = await tryAgain(() => readSafeUtf8File(file, label, maximumBytes))
          const message = content === null ? null : parseMessage(path.basename(name, '.json'), content)
          if (message) found.push({ ...message, time: (await fs.promises.lstat(file)).mtimeMs })
          else if (content === nothing) await removeSafeDataFile(file, label)
        } catch {
          continue
        }
      }
      return found.sort((left, right) => left.time === right.time ? 0 : left.time - right.time).map(({ time: _time, ...message }) => message)
    },
    async keep(owner, id, { text, skillIds, folderId }) {
      const slot = slotOf(owner, id)
      const wanted = `${JSON.stringify({ version: 1, draft: { text, skillIds, folderId } })}\n`
      if (slot.wanted === wanted) return
      slot.wanted = wanted
      await settle(slot)
    },
    async drop(owner, id) {
      const slot = slotOf(owner, id)
      slot.wanted = null
      await settle(slot)
      return slot.wanted === null && slot.written === null
    },
    isKept(owner, id) {
      const { wanted, written } = slotOf(owner, id)
      return wanted !== null && wanted === written
    },
    async flush() {
      await Promise.all([...slots.values()].map(settle))
    },
  }
}
