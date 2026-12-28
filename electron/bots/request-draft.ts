import { realmOwnerKey, type RealmAccountOwner } from '../realm-account'
import { BotRequestError } from './bot-errors'
import { cleanLine } from './bot-input'
import type { BotStore } from './bot-store'

/** 交过来的字按当时的账号排队。切页再读、退出、切回同一账号，都要等前面的写入。 */
export function createRequestDrafts(store: Pick<BotStore, 'readRequest' | 'writeRequest'>) {
  let tail = Promise.resolve()
  let waiting: { owner: RealmAccountOwner; text: string; done: Promise<void> } | null = null
  let revision = 0
  let failed: { key: string; text: string } | null = null
  let submitted: { draftId: string; revision: number; original: string; clearOnSuccess: boolean } | null = null
  const pendingRemoval = new Map<string, string>()

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    waiting = null
    const next = tail.then(work)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  // 配置写好后，文件一时读不出来或删不掉，下次读取还要收尾。新输入落盘后不再清。
  async function read(owner: RealmAccountOwner): Promise<string | null> {
    const key = realmOwnerKey(owner)
    const text = await store.readRequest(owner)
    const remove = text !== null && cleanLine(text) === pendingRemoval.get(key)
    if (remove) await store.writeRequest(owner, '', text)
    pendingRemoval.delete(key)
    return remove ? null : text
  }

  async function write(owner: RealmAccountOwner, text: string): Promise<void> {
    const key = realmOwnerKey(owner)
    try {
      await store.writeRequest(owner, text)
      pendingRemoval.delete(key)
      failed = null
    } catch (error) {
      failed = { key, text }
      throw error
    }
  }

  function save(owner: RealmAccountOwner, text: string): Promise<void> {
    revision += 1
    // 正在写的那一笔让它写完；还在等的几笔只写最后一次，不让快打的字越积越多。
    if (waiting && waiting.owner.realmId === owner.realmId && waiting.owner.userId === owner.userId) {
      waiting.text = text
      return waiting.done
    }
    const batch = {
      owner, text,
      done: enqueue(async (): Promise<void> => {
        if (waiting === batch) waiting = null
        await write(owner, batch.text)
      }),
    }
    waiting = batch
    return batch.done
  }

  return {
    read: (owner: RealmAccountOwner) => enqueue(() => read(owner)),
    save,
    /** 输入框交来的原文可能还没写完。只有这次输入没存成时，才拿它替换不相符的旧稿。 */
    prepare(owner: RealmAccountOwner, request: string, atClick: number): Promise<string> {
      return enqueue(async () => {
        // 等待登录或排队期间已改写、清空，不能再拿旧输入开始生成。
        if (revision !== atClick) throw new BotRequestError('STALE_REVISION', '任务描述已更改，请确认后再生成配置')
        if (failed?.key === realmOwnerKey(owner) && cleanLine(failed.text) === request) {
          const original = failed.text
          await write(owner, original)
          return original
        }
        const previous = await read(owner)
        if (previous === null) await write(owner, request)
        return previous !== null && cleanLine(previous) === request ? previous : request
      })
    },
    /** 生成配置要等 AI 回话。哪怕这期间又输入了一模一样的字，也属于新的一次。 */
    revision: () => revision,
    submitted(draftId: string, atClick: number, original: string) {
      submitted = { draftId, revision: atClick, original, clearOnSuccess: true }
    },
    async restore(owner: RealmAccountOwner, draftId: string, request: string, writing: boolean): Promise<void> {
      const sent = submitted?.draftId === draftId ? submitted : null
      // 停止和配置写好可能同时发生。停止时原稿还在，不能让最后一次通知再删它。
      if (sent) sent.clearOnSuccess = false
      if (writing || (sent && sent.revision !== revision)) return
      await enqueue(() => write(owner, sent?.original ?? request))
    },
    discarded(draftId: string): boolean {
      if (submitted?.draftId !== draftId) return false
      const hasNewerEdit = submitted.revision !== revision
      submitted = null
      return hasNewerEdit
    },
    async configured(owner: RealmAccountOwner, draftId: string, request: string): Promise<void> {
      if (submitted?.draftId !== draftId || !submitted.clearOnSuccess || submitted.revision !== revision) return
      // 同一份配置后续每次改动也会通知，只收一次。保留原文供「重新描述」使用。
      submitted.clearOnSuccess = false
      await enqueue(async () => {
        pendingRemoval.set(realmOwnerKey(owner), request)
        await read(owner)
      })
    },
    idle: () => tail,
  }
}
