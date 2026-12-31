import type { CompanionDetail } from '../../../core/companion-contract'
import type { ToastMessage } from '../../ui/Toast'
import type { BotsApi } from './bots-controller'
import type { MemoryRetry } from './types'

interface RemovedMemory extends Pick<MemoryRetry, 'companionId' | 'memoryId' | 'text'> {
  readonly companionName: string
}
type Enqueue = (lane: string, work: () => Promise<boolean>, needsPrevious: boolean) => Promise<boolean>
type Listener = (retries: readonly MemoryRetry[], bot?: CompanionDetail) => void

interface Group {
  readonly actionGroup: symbol
  items: RemovedMemory[]
  latest: Map<string, symbol>
  pending: number
  timer?: ReturnType<typeof setTimeout>
}

interface Check {
  readonly item: RemovedMemory
  readonly restored: boolean
  finish(ok: boolean, message?: string): void
}

// 跟 Toast 普通显示的时长一致。鼠标停在提示上时，过了合并期仍能点原来的撤销。
const memoryUndoGroupMs = 4200

export type MemoryApi = Pick<BotsApi, 'getCompanion' | 'saveMemory' | 'removeMemory'>
export type MemoryUndo = ReturnType<typeof createMemoryUndo>

/** 只随这一次登录走。切页只换监听的人，不能取消已经点过的整批恢复。 */
export function createMemoryUndo(scope: AbortSignal, service: () => MemoryApi, showToast: (message: ToastMessage) => void) {
  const listeners = new Set<Listener>()
  const checks = new Set<Check>()
  const unobservedWrites = new Set<Check>()
  const offers = new Set<(companionId: string, ids: ReadonlySet<string>) => void>()
  let retries: MemoryRetry[] = []
  let group: Group | undefined

  function publish(bot?: CompanionDetail): void {
    if (!scope.aborted) for (const listener of listeners) listener(retries, bot)
  }

  function forgetRetries(companionId: string, ids: ReadonlySet<string>): void {
    const remaining = retries.filter((entry) => entry.companionId !== companionId || !ids.has(entry.memoryId))
    if (remaining.length !== retries.length) {
      retries = remaining
      publish()
    }
  }

  // 同一编号再次出现时，原来的重试就永久失效。之后客户可能又改了它，甚至又删了它。
  function observe(bot: CompanionDetail): void {
    if (scope.aborted || (!retries.length && !checks.size && !unobservedWrites.size && !offers.size)) return
    const ids = new Set(bot.memories.map(({ memoryId }) => memoryId))
    if (bot.result?.kind === 'news') {
      for (const update of [...offers]) update(bot.companionId, ids)
    }
    // 切页后可能已经读到写入结果，甚至又编辑过。旧回话只能结束那次操作，不能再发布整份旧详情。
    for (const check of unobservedWrites) {
      if (check.item.companionId !== bot.companionId) continue
      if (ids.has(check.item.memoryId) === check.restored) unobservedWrites.delete(check)
    }
    forgetRetries(bot.companionId, ids)
    for (const check of checks) {
      if (check.item.companionId !== bot.companionId) continue
      checks.delete(check)
      check.finish(ids.has(check.item.memoryId) === check.restored)
    }
  }

  async function verify(companionId: string): Promise<void> {
    const pending = [...checks].filter((check) => check.item.companionId === companionId)
    const api = service()
    let result
    try {
      result = await api.getCompanion({ companionId })
    } catch {
      return
    }
    if (scope.aborted || api !== service() || !result.ok || result.data.companionId !== companionId) return
    if (!pending.some((check) => checks.has(check))) return
    observe(result.data)
    publish(result.data)
  }

  function recheck(): void {
    for (const id of new Set([...checks].map(({ item }) => item.companionId))) void verify(id)
  }

  async function write(check: Check): Promise<boolean> {
    if (scope.aborted) return false
    const { companionId, memoryId, text } = check.item
    const api = service()
    let reply
    unobservedWrites.add(check)
    try {
      reply = check.restored
        ? await api.saveMemory({ companionId, restoreId: memoryId, text })
        : await api.removeMemory({ companionId, memoryId })
    } catch {
      reply = null
    }
    const unseen = unobservedWrites.delete(check)
    if (scope.aborted) return false
    if (reply?.ok) {
      if (unseen) {
        observe(reply.data)
        publish(reply.data)
      }
      check.finish(true)
      return true
    }
    if (reply?.error.code === 'ACCOUNT_SWITCHED' || reply?.error.code === 'UNAUTHENTICATED') {
      // 主进程可能已经写成。只查，不再发一次写入。登录还没回来时留到续期或下次打开再核。
      forgetRetries(companionId, new Set([memoryId]))
      checks.add(check)
      await verify(companionId)
      return false
    }
    check.finish(false, reply?.error.customerMessage ?? '暂时无法完成，请重试')
    return false
  }

  function restore(item: RemovedMemory, enqueue: Enqueue, multiple: boolean, retry?: MemoryRetry): Promise<boolean> {
    const { companionId, memoryId } = item
    return enqueue(companionId, () => {
      if (scope.aborted || (retry && !retries.includes(retry))) return Promise.resolve(false)
      return write({
        item,
        restored: true,
        finish(ok, message) {
          if (retry) forgetRetries(companionId, new Set([memoryId]))
          if (ok) return
          const text = multiple ? `“${item.companionName}”的记忆未恢复。${message ?? '请打开这个 Bot 重试'}` : message
          if (text) showToast({ text, signal: scope })
          const entry: MemoryRetry = { ...item, retry: () => restore(item, enqueue, multiple, entry) }
          retries = [...retries, entry]
          publish()
        },
      })
    }, false)
  }

  function offer(batch: Group, enqueue: Enqueue): void {
    const { items } = batch
    const botCount = new Set(items.map(({ companionId }) => companionId)).size
    showToast({
      text: items.length === 1 ? '已删除记忆' : botCount === 1 ? `已删除 ${items.length} 条记忆` : `已从 ${botCount} 个 Bot 删除 ${items.length} 条记忆`,
      actionLabel: '撤销',
      actionGroup: batch.actionGroup,
      signal: scope,
      // 鼠标停在提示上或提示还在排队时，合并期可能早已结束。重标后原编号已经回来，
      // 此后即使再取消也不能用旧按钮恢复它。同批其他记忆的撤销照留。
      until(dismiss) {
        function update(companionId: string, ids: ReadonlySet<string>): void {
          if (batch.items !== items) return
          const remaining = items.filter(item => item.companionId !== companionId || !ids.has(item.memoryId))
          if (remaining.length === items.length) return
          batch.items = remaining
          if (remaining.length) offer(batch, enqueue)
          else dismiss()
        }
        offers.add(update)
        return () => { offers.delete(update) }
      },
      onAction() {
        if (batch.items !== items || scope.aborted) return
        batch.items = []
        for (const item of items) void restore(item, enqueue, botCount > 1)
      },
    })
  }

  function remove(item: RemovedMemory, enqueue: Enqueue): Promise<boolean> {
    if (scope.aborted) return Promise.resolve(false)
    forgetRetries(item.companionId, new Set([item.memoryId]))
    // 按点击时刻合并，即使第二次写盘比第一条提示的显示时间还长。
    const batch = group ??= { items: [], latest: new Map<string, symbol>(), pending: 0, actionGroup: Symbol() }
    // 切页后两次删除可以先后写成、倒着回信。即使新提示已被点过，旧回信也不能再给一次撤销。
    const key = `${item.companionId}:${item.memoryId}`
    const deletion = Symbol()
    batch.latest.set(key, deletion)
    clearTimeout(batch.timer)
    batch.pending += 1
    return enqueue(item.companionId, () => write({
      item,
      restored: false,
      finish(ok, message) {
        if (message) showToast({ text: message, signal: scope })
        batch.pending -= 1
        if (!batch.pending) batch.timer = setTimeout(() => { group = undefined }, memoryUndoGroupMs)
        if (ok && batch.latest.get(key) === deletion) {
          // 一条记忆在提示消失前又被改过、删过，只能恢复最后一次的文字。
          const earlier = batch.items.findIndex((entry) => entry.companionId === item.companionId && entry.memoryId === item.memoryId)
          if (earlier >= 0) batch.items.splice(earlier, 1)
          batch.items.push(item)
          offer(batch, enqueue)
        }
      },
    }), false)
  }

  scope.addEventListener('abort', () => {
    clearTimeout(group?.timer)
    group = undefined
    offers.clear()
    checks.clear()
    unobservedWrites.clear()
    retries = []
    listeners.clear()
  }, { once: true })

  return {
    scope, remove, observe, recheck,
    subscribe(listener: Listener) {
      listeners.add(listener)
      listener(retries)
      return () => { listeners.delete(listener) }
    },
  }
}
