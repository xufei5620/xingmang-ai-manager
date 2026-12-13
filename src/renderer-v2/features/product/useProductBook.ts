import { useEffect, useRef, useState } from 'react'
import type { ProductSession, XingmangApi } from '../../../../electron/ipc-contract'
import { parseProductBook, productPrefix, type Product, type ProductBook } from '../../../../electron/product-project'
import { accountScope } from '../../account-context'
import { useLatestRequest } from '../../latest-request'
import type { ChatApi } from '../chat/api'
import { registerHistoryFlusher } from '../chat/storage'
import { createProduct } from './model'

type SaveState = 'saving' | 'saved' | 'failed'

// 已在写盘时只留下次要写的最新快照。发出付费请求前要等到包含本次请求号的快照真的写好。
export function productWriter(api: Pick<ChatApi, 'writeHistory'>, session: ProductSession, report: (state: SaveState) => void) {
  let pending: ProductBook | null = null
  let writing: Promise<boolean> | null = null
  let closed = false
  async function drain(): Promise<boolean> {
    while (pending && !closed) {
      const book = pending
      try {
        const index = JSON.stringify(book)
        parseProductBook(index)
        await api.writeHistory({ scope: productPrefix + session.scope, productSession: session, index, keys: [], put: [] })
      } catch {
        if (!closed) report('failed')
        return false
      }
      if (pending === book) pending = null
    }
    if (!closed) report('saved')
    return !closed
  }
  function flush(): Promise<boolean> {
    if (closed) return Promise.resolve(false)
    if (writing) return writing
    if (!pending) return Promise.resolve(true)
    report('saving')
    writing = drain().then(saved => {
      writing = null
      // A last edit can arrive between the drain resolving and this continuation.
      return saved && pending ? flush() : saved
    })
    return writing
  }
  return {
    save(book: ProductBook) { pending = book; return flush() },
    flush,
    revoke() { closed = true; pending = null },
  }
}

export function useProductBook(api: ChatApi, bridge: XingmangApi, scope: string) {
  const owner = useLatestRequest()
  const [attempt, setAttempt] = useState(0)
  const [book, setBook] = useState<ProductBook | null>(null)
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState<SaveState>('saved')
  const live = useRef<{ book: ProductBook; session: ProductSession; writer: ReturnType<typeof productWriter> } | null>(null)
  useEffect(() => {
    const current = owner.begin()
    setBook(null)
    setFailure('')
    setSaving('saved')
    const revoke = () => {
      owner.invalidate()
      live.current?.writer.revoke()
      live.current = null
      setBook(null)
      setFailure('当前登录已变化，请返回创作后重新进入。')
    }
    const unsubscribe = bridge.onAccountSessionChanged(next => {
      if (!next.authenticated || accountScope(next) !== scope) revoke()
    })
    const unregister = registerHistoryFlusher(async () => { await live.current?.writer.flush() })
    async function open() {
      const snapshot = await api.readHistory(productPrefix + scope)
      if (!current()) return
      const session = snapshot.productSession
      if (session?.scope !== scope || !Number.isSafeInteger(session.revision)) throw new Error('账号未验证')
      const loaded = parseProductBook(snapshot.index)
      if (!loaded.items.length) {
        const blank = createProduct()
        loaded.items.push(blank)
        loaded.current = blank.id
      }
      const writer = productWriter(api, session, state => { if (current()) setSaving(state) })
      live.current = { book: loaded, session, writer }
      setBook(loaded)
    }
    void open().catch(() => {
      if (current()) setFailure('未能读取本账号的商品项目，未覆盖本机记录。请确认登录和存储状态后重试。')
    })
    return () => {
      owner.invalidate()
      unsubscribe()
      unregister()
      live.current = null
    }
  }, [api, bridge, scope, attempt, owner])

  function replace(next: ProductBook): Promise<boolean> {
    const store = live.current
    if (!store) return Promise.resolve(false)
    store.book = next
    setBook(next)
    return store.writer.save(next)
  }
  function update(item: Product): Promise<boolean> {
    const latest = live.current?.book
    if (!latest || item.id !== latest.current) return Promise.resolve(false)
    return replace({ ...latest, items: latest.items.map(row => row.id === item.id ? item : row) })
  }
  function currentItem() {
    const latest = live.current?.book
    return latest?.items.find(row => row.id === latest.current)
  }
  return { book, failure, saving, currentItem, update, replace, owner, live,
    reload: () => setAttempt(i => i + 1), retrySave: () => live.current?.writer.flush() }
}
