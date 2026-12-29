import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { useDraftWarnings } from '../../../pages/shared/unsaved-text'

// 待补写的是已保存的那一稿。换设置页要保留，编辑或取消新草稿也不应把它清掉。
type DraftName = 'instructions' | 'instructions-retry' | 'display-name'
interface Draft {
  readonly text: string
  readonly unsaved?: string
}

type Drafts = Readonly<Partial<Record<DraftName, Draft>>>

interface PendingSave {
  readonly draft: Draft | undefined
  readonly label: string
}

interface DraftState {
  readonly drafts: Drafts
  update(change: (current: Drafts) => Drafts): void
  trackSave(save: PendingSave): () => void
}

const DraftContext = createContext<DraftState>({ drafts: {}, update: () => undefined, trackSave: () => () => undefined })

/** 换设置页时保留草稿，离开设置前把会丢失的几项一起问清楚。 */
export function SettingsDrafts({ children, onEditingChange }: { children: ReactNode; onEditingChange?(editing: boolean): void }) {
  const [drafts, setDrafts] = useState<Drafts>({})
  // 换页会卸载编辑器，提交仍在继续。回来后改的即使同名同字，也要算新的一稿。
  const [pending, setPending] = useState<readonly PendingSave[]>([])
  const unsaved = Object.values(drafts)
    .filter((draft) => !pending.some((save) => save.draft === draft))
    .map((draft) => draft?.unsaved).filter(Boolean).join('、')
  const saving = [...new Set(pending.map((save) => save.label))].join('、')
  useDraftWarnings(unsaved, saving)
  // 切到设置里的别页也还在编辑。外壳只需要知道是不是该等，不需要拿走草稿。
  const editing = drafts['display-name'] !== undefined || !!unsaved || !!saving
  useLayoutEffect(() => {
    if (!editing || !onEditingChange) return
    onEditingChange(true)
    return () => onEditingChange(false)
  }, [editing, onEditingChange])
  const value = useMemo<DraftState>(() => ({
    drafts,
    update: setDrafts,
    trackSave(save) {
      setPending((current) => [...current, save])
      return () => setPending((current) => current.filter((entry) => entry !== save))
    },
  }), [drafts])
  return <DraftContext value={value}>{children}</DraftContext>
}

export function useSettingsDraft(name: DraftName) {
  const { drafts, update, trackSave } = useContext(DraftContext)
  const draft = drafts[name]
  const change = useCallback((text: string | undefined, unsaved?: string) => {
    update((current) => {
      // 旧的保存回话只能清自己提交的那份。取消后重写的昵称即使字一样，也是另一份。
      if (name === 'display-name' && text === undefined && current[name] !== draft) return current
      // 收到已保存的指令后只清一次离开提醒，避免同一稿反复触发同步。
      if (name === 'instructions' && current[name]?.text === text && current[name]?.unsaved === unsaved) return current
      return { ...current, [name]: text === undefined ? undefined : { text, unsaved } }
    })
  }, [name, draft, update])
  return [draft?.text, change, (label: string) => trackSave({ draft, label })] as const
}
