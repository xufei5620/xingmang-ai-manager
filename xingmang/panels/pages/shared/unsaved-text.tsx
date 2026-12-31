import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Button } from '../../ui/controls'
import { useDeliberateClick } from '../../ui/deliberate-click'
import { OverlayRootContext } from '../../ui/Popover'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'

export const EditingBeforeUpdate = createContext(false)

/** 只把更新弹窗里的位置交给原稿所在的页面。草稿和保存逻辑仍留在原处。 */
export interface DraftEditor {
  readonly root: HTMLElement
  close(): void
}

type Resume = (editor: DraftEditor | null) => void

interface TrackedText {
  readonly unsaved: string
  readonly saving: string
  readonly unconfirmed?: boolean
  readonly resume?: Resume
  readonly discard?: () => void
}

interface UnsavedTextTracker {
  /** 已经提交的保存不会随离开撤销，不能再让客户选「不保存」。 */
  track(unsaved: string, options?: Partial<Omit<TrackedText, 'unsaved'>>): () => void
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
export function useUnsavedText(label: string, dirty: boolean, saving: boolean | 'unconfirmed' = false, resume?: Resume, discard?: () => void): void {
  useDraftWarnings(dirty && !saving ? label : '', saving ? label : '', resume, saving === 'unconfirmed', discard)
}

/** 继续编辑后沿用原来的登记，避免打字途中暂时清空、自动保存或改了提示就把编辑框关掉。 */
export function useUpdateEditor(label: string, dirty: boolean, saving: boolean | 'unconfirmed' = false, discard?: () => void): DraftEditor | null {
  const [editing, setEditing] = useState<{ editor: DraftEditor; label: string } | null>(null)
  const activeLabel = editing?.label ?? label
  const resume = useCallback((editor: DraftEditor | null) => {
    setEditing(editor && { editor, label: activeLabel })
  }, [activeLabel])
  useUnsavedText(activeLabel, dirty || !!editing, !editing && saving, resume, discard)
  return editing?.editor ?? null
}

/** 只在更新框里打开当前草稿，页面本身和其他操作仍然不可用。 */
export function UpdateDraftDialog({ editor, label, children, footer }: {
  editor: DraftEditor
  label: string
  children: ReactNode
  footer?: ReactNode
}) {
  return (
    <OverlayRootContext value={editor.root}>
      <SettingsSubdialog label={label} width={520} top={190} onClose={editor.close} footer={<>
        <Button onClick={editor.close}>返回更新</Button>
        {footer}
      </>}>
        <h2>{label}</h2>
        <p className="settings-lead">重启后未保存的内容会丢失。需要保留的文字可以选中复制。</p>
        {children}
      </SettingsSubdialog>
    </OverlayRootContext>
  )
}

/** 一次离开只问一次。两组都只传项目名称，不传客户输入的内容。 */
export function useDraftWarnings(unsaved: string, saving: string, resume?: Resume, unconfirmed = false, discard?: () => void): void {
  const { track } = useContext(UnsavedTextContext)
  useEffect(() => unsaved || saving ? track(unsaved, { saving, resume, unconfirmed, discard }) : undefined, [unsaved, saving, track, resume, unconfirmed, discard])
}

function createTracker(ask: (asking: Asking | null) => void, setDirty: (dirty: boolean) => void): UnsavedTextTracker & { warning(asked?: string): string } {
  const entries = new Set<TrackedText>()
  /** 客户已经答应离开，接着走的这一下，路上再碰到别的关口不再问一遍。 */
  let answered = false
  return {
    // 重登时设置和当前页一起问。这里只取项目名称，不留编辑器回调或输入内容。
    warning(asked) {
      const labels = new Set<string>()
      const saving = new Set<string>()
      for (const entry of entries) {
        if (entry.unsaved && entry.unsaved !== asked) labels.add(entry.unsaved)
        if (entry.saving) saving.add(entry.saving)
      }
      return (labels.size ? `${[...labels].join('、')}还没保存。` : '')
        + (saving.size ? `${[...saving].join('、')}还不能确认是否已保存。` : '')
    },
    track(unsaved, options) {
      const entry = { unsaved, saving: '', ...options }
      entries.add(entry)
      if (entries.size === 1) setDirty(true)
      return () => {
        entries.delete(entry)
        // 问着的时候存好了，或者整页被换掉（登录过期），这个问题就过时了。
        if (entries.size === 0) {
          setDirty(false)
          ask(null)
        }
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
            // 重启请求会立即读取主进程的登记。先让页面撤回已放弃的草稿，避免再问一次。
            if (entry.discard && !entry.saving && entries.has(entry)) flushSync(entry.discard)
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
export function useUnsavedTextGuard(): { readonly tracker: ReturnType<typeof createTracker>; readonly question: ReactNode; readonly dirty: boolean } {
  const [asking, setAsking] = useState<Asking | null>(null)
  const [dirty, setDirty] = useState(false)
  const [tracker] = useState(() => createTracker(setAsking, setDirty))
  const stay = useCallback(() => setAsking((current) => current === asking ? null : current), [asking])
  return { tracker, dirty, question: asking && <UnsavedTextDialog asking={asking} onStay={stay} /> }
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
  const { unsaved, saving, leave, resume } = asking
  const updating = useContext(EditingBeforeUpdate)
  const root = useContext(OverlayRootContext)
  const [editing, setEditing] = useState(false)
  useLayoutEffect(() => {
    // 设置和确认框共用弹层容器，Dialog 只挡住了主页面，Shift+Tab 还能走回设置。
    const settings = root?.querySelector<HTMLElement>('.xm-settings')
    if (editing || !settings || settings.inert) return
    settings.inert = true
    return () => { settings.inert = false }
  }, [root, editing])
  useLayoutEffect(() => {
    if (!editing || !resume || !root) return
    resume({ root, close: onStay })
    return () => {
      resume(null)
      // 撤回更新、断网时也取消原来的离开请求，不能重新弹出已经回答过的问题。
      onStay()
    }
  }, [editing, resume, root, onStay])
  if (editing) return null
  function stay() {
    if (updating && resume && !saving) setEditing(true)
    else onStay()
  }
  const title = saving || '有没保存的内容'
  const footer = (
    <>
      <Button onClick={(event) => confirm(event, leave)}>{saving ? '仍然离开' : '不保存'}</Button>
      <Button variant="primary" onClick={stay}>{saving ? '留在这里' : '继续编辑'}</Button>
    </>
  )
  return (
    <SettingsSubdialog label={title} width={400} top={250} className="small centered" onClose={onStay} footer={footer}>
      <h2>{title}</h2>
      {saving && <p>{asking.unconfirmed ? '还不能确认是否已保存。离开后请先核对，再决定是否重新保存。' : '正在保存，离开后仍可能存上。'}</p>}
      {unsaved && <p>{unsaved}{saving && '的新修改'}还没保存，现在离开就没了。</p>}
    </SettingsSubdialog>
  )
}
