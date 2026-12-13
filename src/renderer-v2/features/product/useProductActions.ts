import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { XingmangApi } from '../../../../electron/ipc-contract'
import { productAssetId, versionLimit, type Product, type Role } from '../../../../electron/product-project'
import { accountScope } from '../../account-context'
import { useBackgroundWork } from '../../background-work'
import { useChatImageWork } from '../../chat-image-work'
import { useLatestRequest } from '../../latest-request'
import type { ChatApi } from '../chat/api'
import { attachmentErrorMessage, chatAssetSaveErrorMessage, chatErrorMessage, chatImageDownloadRetryFailure, createId, offersImageDownloadRetry } from '../chat/state'
import type { useChatController } from '../chat/useChatController'
import { useBrowserOnline, useOnlineStatus } from '../shell/useOnlineStatus'
import { addResult, changeFacts, changeShot, delivery, editChoices, generateInput, type EditChoice } from './model'
import { useProductBook } from './useProductBook'
import { measureImage, useProductImages } from './useProductImages'

export interface ProductProps {
  api: ChatApi
  bridge: XingmangApi
  chat: Pick<ReturnType<typeof useChatController>, 'groups' | 'preparations' | 'refreshModels' | 'groupLoading' | 'groupError' | 'site'>
  active: boolean
  scope: string
  balance: string | null
  pickLibrary: () => Promise<string | null>
  refreshLibrary: () => void
  onBack: () => void
}
type Work = 'pick' | 'save' | 'copy' | 'generate' | 'download'
type Lock = { kind: Work; requestId?: string; sent?: boolean }

export function useProductActions({ api, bridge, chat, active, scope, pickLibrary, refreshLibrary }: ProductProps, history?: string) {
  const store = useProductBook(api, bridge, scope)
  const item = store.book?.items.find(row => row.id === store.book?.current)
  const { sizes, verify, originalOnly } = useProductImages(bridge, store, item, active, history)
  const [notice, tell] = useState('')
  const [work, setWork] = useState<Work | null>(null)
  const lock = useRef<Lock | null>(null)
  const view = useLatestRequest()
  const [selection, setSelection] = useState<EditChoice | null>(null)
  const choices = editChoices(chat.groups, chat.preparations, chat.site)
  const choice = selection ? choices.find(c => c.model === selection.model && c.group === selection.group) : choices[0]
  const online = useBrowserOnline()
  const offline = useOnlineStatus().offline || !online
  const present = useRef({ active, offline, choices })
  present.current = { active, offline, choices }
  useChatImageWork(work === 'generate')
  useBackgroundWork('product', work === 'generate' || work === 'download', 'chat')
  useLayoutEffect(() => {
    if (!active) view.invalidate()
  }, [active, view])
  useEffect(() => {
    const cancel = () => {
      const job = lock.current
      lock.current = null
      if (job?.kind === 'generate' && job.sent && job.requestId) void api.cancel(job.requestId).catch(() => {})
    }
    const unsubscribe = bridge.onAccountSessionChanged(next => {
      if (!next.authenticated || accountScope(next) !== scope) cancel()
    })
    return () => { unsubscribe(); cancel() }
  }, [api, bridge, scope])

  function begin(kind: Work) {
    const session = store.live.current?.session
    if (!session || !item || !active || lock.current || store.currentItem() !== item) return
    const job: Lock = { kind }
    lock.current = job
    setWork(kind)
    tell('')
    const owned = store.owner.capture()
    const visible = view.capture()
    const current = (target = item) => owned() && lock.current === job && store.currentItem() === target
    const here = (target = item) => current(target) && visible() && present.current.active
    async function verified(target = item) {
      const now = await api.readSession()
      return here(target) && now.authenticated && accountScope(now) === scope
    }
    function finish() {
      if (lock.current !== job) return
      lock.current = null
      if (owned()) setWork(null)
    }
    return { job, session, current, here, verified, finish }
  }

  async function pick(library: boolean) {
    const op = begin('pick')
    if (!item || !op) return
    try {
      if (!await op.verified()) return
      const id = library ? await pickLibrary() : (await api.pickImages(1, op.session))[0]?.assetId
      if (!id || !op.here()) return
      if (!productAssetId(id) || !await measureImage(id)) {
        if (op.here()) tell('无法读取这张原图，请从本账号的作品库重新选择或导入。')
        return
      }
      if (!await op.verified()) return
      if (item.reference === id) { await verify(); return }
      void store.update(changeFacts(item, { reference: id }))
      if (item.reference) tell('原图已更换。原有结果仅作历史参考，请为新原图生成三张图。')
      refreshLibrary()
    } catch (error) {
      if (op.here()) tell(attachmentErrorMessage(error))
    } finally { op.finish() }
  }

  // 只从人工确认框进入。确定收费用的模型、分组和原图后先存请求号，存盘期间离开、停止、
  // 换账号或能力撤销都不发送。请求发出后可以离开，结果仍只写回发起时的款、任务和版本。
  async function run(confirmed: EditChoice | 'download') {
    const retry = confirmed === 'download'
    const shot = item?.shots[item.role]
    if (!item || !shot || offline || shot.versions.length >= versionLimit) return
    const held = shot.attempt
    if (retry && (held?.phase !== 'download' || held.revision !== item.revision)) return
    const op = begin(retry ? 'download' : 'generate')
    if (!op) return
    const requestId = retry && held ? held.requestId : createId()
    op.job.requestId = requestId
    const submitted = retry ? item : changeShot(item, { attempt: { requestId, revision: item.revision, phase: 'submitted' } })
    let target = item
    try {
      const input = retry ? null : generateInput(item, confirmed, requestId)
      if (!retry) {
        target = submitted
        const saved = await store.update(target)
        if (!op.current(target)) return
        if (!saved) {
          void store.update(item)
          tell('项目未能保存，本次未发送。请检查本机存储后重试。')
          return
        }
      }
      const original = retry || await measureImage(target.reference)
      if (!op.current(target)) return
      const authorized = original && op.here(target) && await op.verified(target)
      const ready = retry || present.current.choices.some(c => c.group === confirmed.group && c.model === confirmed.model)
      if (!authorized || !op.here(target) || !ready || present.current.offline || navigator.onLine === false) {
        if (op.current(target)) {
          if (!retry) void store.update(item)
          tell('本次未发送。请核对原图、登录、网络和所选模型。')
          void verify()
        }
        return
      }
      op.job.sent = true
      const assets = input ? await api.generateImage(input, op.session) : await api.retryImageDownload(requestId, op.session)
      if (!op.current(target)) return
      if (assets.length !== 1 || !productAssetId(assets[0].assetId)) throw new Error('结果无法确认，请查看作品库，先别重复生成。')
      const result = addResult(target, assets[0].assetId)
      await store.update(result)
      if (op.current(result)) refreshLibrary()
    } catch (error) {
      if (!op.current(target)) return
      const download = retry ? chatImageDownloadRetryFailure(error) : null
      const message = download?.note ?? chatErrorMessage(error)
      const offered = download?.offered ?? offersImageDownloadRetry(message)
      const phase = offered ? 'download' : retry ? 'expired' : 'failed'
      void store.update(changeShot(item, { attempt: { requestId, revision: item.revision, phase } }))
      tell(message)
    } finally { op.finish() }
  }

  function stop() {
    const job = lock.current
    if (!item || job?.kind !== 'generate' || !job.requestId) return
    lock.current = null
    setWork(null)
    const shot = item.shots[item.role]
    if (shot.attempt?.requestId === job.requestId) {
      void store.update(changeShot(item, { attempt: { ...shot.attempt, phase: 'stopped' } }))
    }
    if (job.sent) {
      void api.cancel(job.requestId).catch(() => {})
      tell('已停止等待。服务端仍可能完成并计费，请在作品库和用量账单核对。')
    } else tell('已停止，本次未发送。')
  }

  async function exportFile(which: 'original' | 'copy' | Role) {
    const op = begin(which === 'copy' ? 'copy' : 'save')
    if (!op || !item) return
    try {
      const checked = await verify()
      if (!op.here()) return
      if (!checked) { tell('图片状态正在更新，请核对后重试。'); return }
      const list = delivery(item, checked)
      if (!checked[item.reference] || (which !== 'original' && !list)) {
        tell('原图或成图已失效。请重新选择原图，或为缺图的任务重新生成并核对。')
        return
      }
      if (!await op.verified()) return
      if (which === 'copy' && list) {
        await api.copyText(list.text)
        if (op.here()) tell('已复制交付清单。')
        return
      }
      const file = which === 'original' ? item.reference : list?.files.find(row => row.role === which)?.assetId
      if (!file) return
      const result = await api.saveAsset(file, op.session)
      if (op.here()) tell(result.saved ? '已另存所选图片的原始文件。' : '已取消另存，未保存文件。')
    } catch (error) {
      if (op.here()) tell(which === 'copy' ? '无法访问剪贴板，请选中清单手动复制。' : chatAssetSaveErrorMessage(error))
    } finally { op.finish() }
  }

  return { store, item, sizes, verify, originalOnly, work, notice, tell, choices, choice, setSelection, offline, pick, run, stop, exportFile }
}
