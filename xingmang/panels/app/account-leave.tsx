import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useUnsavedTextGuard } from '../pages/shared/unsaved-text'
import { Button } from '../ui/controls'
import { useDeliberateClick } from '../ui/deliberate-click'
import { ClosePopoverContext, PopoverCard } from '../ui/Popover'

interface PendingSave {
  readonly label: string
  readonly done: Promise<{ readonly ok: boolean }>
  readonly inEditor: boolean
}

type ReadPending = () => PendingSave | undefined

/** 每个窗口各一份。只给账号菜单看当前登录下的保存结果，不传草稿内容。 */
export const AccountLeaveContext = createContext<{ current?: ReadPending } | null>(null)

interface FailedSave {
  readonly read: ReadPending
  readonly pending: PendingSave
  leave(): void
}

/** 菜单在普通弹窗上面，跟切换账号时已有的询问一样，直接换掉菜单里的内容。 */
function ConfirmInMenu({ label, stay, leave }: { label: string; stay(): void; leave(): void }) {
  const confirm = useDeliberateClick()
  return (
    <PopoverCard>
      <div className="account-switcher-ask" role="dialog" aria-label="有没保存的内容">
        <p>{label}还没保存，现在离开就没了。</p>
        <div>
          <Button variant="quiet" onClick={(event) => confirm(event, leave)}>不保存</Button>
          <Button variant="primary" autoFocus onClick={stay}>继续编辑</Button>
        </div>
      </div>
    </PopoverCard>
  )
}

/** 普通切页不等。退出、换人时等最后一笔，关掉菜单或换了人就撤销这次操作。 */
export function useAccountLeave(pageCheck: 'before-open' | 'after-menu' | 'none') {
  const scope = useContext(AccountLeaveContext)
  const closeMenu = useContext(ClosePopoverContext)
  // 打开切换列表、设置里的退出确认前，外壳已问过那时显示的失败。之后才失败的不能跳过。
  const [checked] = useState(() => {
    const pending = scope?.current?.()
    return pageCheck === 'before-open' && pending?.inEditor ? pending.done : undefined
  })
  const { tracker, question } = useUnsavedTextGuard()
  const waiting = useRef<PendingSave | null>(null)
  const [saving, setSaving] = useState<{ accountId?: string | null }>()
  const [failure, setFailure] = useState<FailedSave | null>(null)
  useLayoutEffect(() => () => { waiting.current = null }, [])

  function proceed(failed: FailedSave): void {
    setFailure(null)
    if (scope?.current !== failed.read) return
    const latest = failed.read()
    if (!latest || latest.done === failed.pending.done) failed.leave()
  }

  useEffect(() => {
    if (!failure || scope?.current !== failure.read) return
    const { read, pending, leave } = failure
    // 菜单直接退出时还会问当前页面。失败已经显示在编辑框旁的，由页面问，避免问两次。
    if (pageCheck === 'after-menu' && read()?.inEditor) {
      leave()
      return
    }
    if (closeMenu) return
    const release = tracker.track(pending.label)
    tracker.guard(() => proceed(failure))
    return release
  }, [pageCheck, closeMenu, failure, scope, tracker])

  function guard(leave: () => void, accountId?: string | null): void {
    if (waiting.current) return
    const read = scope?.current
    const pending = read?.()
    if (!read || !pending || pending.done === checked || (pageCheck === 'after-menu' && pending.inEditor)) return leave()
    waiting.current = pending
    setSaving({ accountId })
    void pending.done.then((reply) => {
      if (waiting.current !== pending) return
      waiting.current = null
      setSaving(undefined)
      if (scope?.current !== read) return
      const latest = read()
      if (latest && latest.done !== pending.done) return guard(leave, accountId)
      if (reply.ok) leave()
      else setFailure({ read, pending, leave })
    })
  }

  function cancelSignOut() {
    // 保存照常完成，只撤掉等它回话的这次退出。
    waiting.current = null
    setSaving(undefined)
    closeMenu?.()
  }

  const inMenu = failure && closeMenu && <ConfirmInMenu label={failure.pending.label} stay={closeMenu} leave={() => proceed(failure)} />
  return { guard, question: inMenu || question, savingFor: saving?.accountId, cancelSignOut: pageCheck === 'after-menu' && saving ? cancelSignOut : undefined }
}
