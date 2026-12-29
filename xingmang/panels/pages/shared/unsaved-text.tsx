import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { Button } from '../../ui/controls'
import { useDeliberateClick } from '../../ui/deliberate-click'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'

interface TrackedText {
  readonly unsaved: string
  readonly saving: string
}

interface UnsavedTextTracker {
  /** 已经提交的保存不会随离开撤销，不能再让客户选「不保存」。 */
  track(unsaved: string, saving?: string): () => void
  /** 没有待处理的内容就直接走，否则等客户确认离开。先问的那次没有返回值。 */
  guard<T>(leave: () => T): T | undefined
}

/** 预览页没有地方可以离开，不用问。 */
const UnsavedTextContext = createContext<UnsavedTextTracker>({ track: () => () => undefined, guard: (leave) => leave() })

/** 问的时候要做的那件事也记着。 */
interface Asking extends TrackedText {
  leave(): void
}

export function useLeaveGuard(): UnsavedTextTracker['guard'] {
  return useContext(UnsavedTextContext).guard
}

/** 只给字写得多的几处用。邮箱授权码、充值码这类不能留的不要用它。 */
export function useUnsavedText(label: string, dirty: boolean, saving = false): void {
  useDraftWarnings(dirty && !saving ? label : '', saving ? label : '')
}

/** 一次离开只问一次。两组都只传项目名称，不传客户输入的内容。 */
export function useDraftWarnings(unsaved: string, saving: string): void {
  const { track } = useContext(UnsavedTextContext)
  useEffect(() => unsaved || saving ? track(unsaved, saving) : undefined, [unsaved, saving, track])
}

function createTracker(ask: (asking: Asking | null) => void): UnsavedTextTracker {
  const entries = new Set<TrackedText>()
  /** 客户已经答应离开，接着走的这一下，路上再碰到别的关口不再问一遍。 */
  let answered = false
  return {
    track(unsaved, saving = '') {
      const entry = { unsaved, saving }
      entries.add(entry)
      return () => {
        entries.delete(entry)
        // 问着的时候存好了，或者整页被换掉（登录过期），这个问题就过时了。
        if (entries.size === 0) ask(null)
      }
    },
    guard(leave) {
      const [entry] = entries
      if (!entry || answered) return leave()
      ask({
        ...entry,
        leave() {
          ask(null)
          answered = true
          try {
            leave()
          } finally {
            answered = false
          }
        },
      })
      return undefined
    },
  }
}

/** 页面和设置各用一份：关设置时不问底下那一页，换页面时不问设置。退出登录、重启这类两处都要问，用 `joinLeaveGuards`。 */
export function useUnsavedTextGuard(): { readonly tracker: UnsavedTextTracker; readonly question: ReactNode } {
  const [asking, setAsking] = useState<Asking | null>(null)
  const [tracker] = useState(() => createTracker(setAsking))
  return { tracker, question: asking && <UnsavedTextDialog asking={asking} onStay={() => setAsking(null)} /> }
}

/** 盖在页面上的那一层用：写了一半的只记自己的；要连底下那一页一起离开时，两处挨个问，都答应了才走。 */
export function joinLeaveGuards(own: UnsavedTextTracker, underneath: UnsavedTextTracker): UnsavedTextTracker {
  return { track: own.track, guard: (leave) => own.guard(() => underneath.guard(leave)) }
}

export function UnsavedTextProvider({ tracker, children }: { tracker: UnsavedTextTracker; children: ReactNode }) {
  return <UnsavedTextContext value={tracker}>{children}</UnsavedTextContext>
}

/** 双击离开的那个按钮时，第二下不能正好确认离开。 */
function UnsavedTextDialog({ asking, onStay }: { asking: Asking; onStay(): void }) {
  const confirm = useDeliberateClick()
  const { unsaved, saving, leave } = asking
  const title = saving || '有没保存的内容'
  const footer = (
    <>
      <Button onClick={(event) => confirm(event, leave)}>{saving ? '仍然离开' : '不保存'}</Button>
      <Button variant="primary" onClick={onStay}>{saving ? '留在这里' : '继续编辑'}</Button>
    </>
  )
  return (
    <SettingsSubdialog label={title} width={400} top={250} className="small centered" onClose={onStay} footer={footer}>
      <h2>{title}</h2>
      {saving && <p>正在保存，离开后仍可能存上。</p>}
      {unsaved && <p>{unsaved}{saving && '的新修改'}还没保存，现在离开就没了。</p>}
    </SettingsSubdialog>
  )
}
