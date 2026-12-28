import type { RealmAccountOwner } from '../realm-account'
import { cleanLine } from './bot-input'
import type { BotStore } from './bot-store'

/** 交过来的字按当时的账号排队。切页再读、退出、切回同一账号，都要等前面的写入。 */
export function createRequestDrafts(store: Pick<BotStore, 'readRequest' | 'writeRequest'>) {
  let tail = Promise.resolve()
  let waiting: { owner: RealmAccountOwner; text: string; done: Promise<void> } | null = null
  let revision = 0
  let submitted: { draftId: string; revision: number } | null = null

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    waiting = null
    const next = tail.then(work)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  return {
    read: (owner: RealmAccountOwner) => enqueue(() => store.readRequest(owner)),
    save(owner: RealmAccountOwner, text: string): Promise<void> {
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
          // 原件读不出来时不覆盖，下一次编辑再试。
          const previous = await store.readRequest(owner)
          if ((previous ?? '') !== batch.text) await store.writeRequest(owner, batch.text)
        }),
      }
      waiting = batch
      return batch.done
    },
    /** 生成配置要等 AI 回话。哪怕这期间又输入了一模一样的字，也属于新的一次。 */
    revision: () => revision,
    submitted(draftId: string, atClick: number) {
      submitted = { draftId, revision: atClick }
    },
    async configured(owner: RealmAccountOwner, draftId: string, request: string): Promise<void> {
      if (submitted?.draftId !== draftId) return
      const atClick = submitted.revision
      submitted = null
      if (atClick !== revision) return
      await enqueue(async () => {
        const text = await store.readRequest(owner)
        if (text !== null && cleanLine(text) === request) await store.writeRequest(owner, '')
      })
    },
    idle: () => tail,
  }
}
