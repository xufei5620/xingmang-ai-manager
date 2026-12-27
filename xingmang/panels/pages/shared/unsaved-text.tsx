import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { Button } from '../../ui/controls'
import { useDeliberateClick } from '../../ui/deliberate-click'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'

interface UnsavedTextTracker {
  /** 写了一半的先记下名字；存好、撤掉、关掉以后调用返回的那个。 */
  track(label: string): () => void
  /** 要离开时用它包一层：没有写了一半的直接走，有就先问，客户点了「不保存」才走。先问的那次没有返回值。 */
  guard<T>(leave: () => T): T | undefined
}

/** 预览页没有地方可以离开，不用问。 */
const UnsavedTextContext = createContext<UnsavedTextTracker>({ track: () => () => undefined, guard: (leave) => leave() })

/** 问的时候要做的那件事也记着。 */
interface Asking {
  readonly label: string
  leave(): void
}

export function useLeaveGuard(): UnsavedTextTracker['guard'] {
  return useContext(UnsavedTextContext).guard
}

/** 只给字写得多的几处用。邮箱授权码、充值码这类不能留的不要用它。 */
export function useUnsavedText(label: string, dirty: boolean): void {
  const { track } = useContext(UnsavedTextContext)
  useEffect(() => dirty ? track(label) : undefined, [dirty, label, track])
}

function createTracker(ask: (asking: Asking | null) => void): UnsavedTextTracker {
  const labels = new Map<symbol, string>()
  /** 客户已经答应不要了：接着走的这一下，路上再碰到别的关口不再问一遍。 */
  let answered = false
  return {
    track(label) {
      const key = Symbol(label)
      labels.set(key, label)
      return () => {
        labels.delete(key)
        // 问着的时候存好了，或者整页被换掉（登录过期），这个问题就过时了。
        if (labels.size === 0) ask(null)
      }
    },
    guard(leave) {
      const [label] = labels.values()
      if (label === undefined || answered) return leave()
      ask({
        label,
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
  return { tracker, question: asking && <UnsavedTextDialog label={asking.label} onLeave={asking.leave} onStay={() => setAsking(null)} /> }
}

/** 盖在页面上的那一层用：写了一半的只记自己的；要连底下那一页一起离开时，两处挨个问，都答应了才走。 */
export function joinLeaveGuards(own: UnsavedTextTracker, underneath: UnsavedTextTracker): UnsavedTextTracker {
  return { track: own.track, guard: (leave) => own.guard(() => underneath.guard(leave)) }
}

export function UnsavedTextProvider({ tracker, children }: { tracker: UnsavedTextTracker; children: ReactNode }) {
  return <UnsavedTextContext value={tracker}>{children}</UnsavedTextContext>
}

/** 双击离开的那个按钮时，第二下不能正好落在「不保存」上。 */
function UnsavedTextDialog({ label, onLeave, onStay }: { label: string; onLeave(): void; onStay(): void }) {
  const confirm = useDeliberateClick()
  return (
    <SettingsSubdialog label="有没保存的内容" width={400} top={250} className="small centered" onClose={onStay} footer={<><Button onClick={(event) => confirm(event, onLeave)}>不保存</Button><Button variant="primary" onClick={onStay}>继续编辑</Button></>}>
      <h2>有没保存的内容</h2>
      <p>{label}还没保存，现在离开就没了。</p>
    </SettingsSubdialog>
  )
}
