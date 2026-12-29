import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { useUnsavedText } from '../../../pages/shared/unsaved-text'

// 待补写的是已保存的那一稿。换设置页要保留，编辑或取消新草稿也不应把它清掉。
type DraftName = 'instructions' | 'instructions-retry' | 'display-name'
interface Draft {
  readonly text: string
  readonly unsaved?: string
}

type Drafts = Readonly<Partial<Record<DraftName, Draft>>>

const DraftContext = createContext<{ readonly drafts: Drafts; update(change: (current: Drafts) => Drafts): void }>({ drafts: {}, update: () => undefined })

/** 改到一半去看别的页，回来还在。设置关掉、换了人就没了；字多的那一样给个名字，关之前先问一句。 */
export function SettingsDrafts({ children, onEditingChange }: { children: ReactNode; onEditingChange?(editing: boolean): void }) {
  const [drafts, setDrafts] = useState<Drafts>({})
  const unsaved = Object.values(drafts).find((draft) => draft?.unsaved !== undefined)?.unsaved
  useUnsavedText(unsaved ?? '', unsaved !== undefined)
  // 切到设置里的别页也还在编辑。外壳只需要知道是不是该等，不需要拿走草稿。
  const editing = drafts['display-name'] !== undefined || unsaved !== undefined
  useLayoutEffect(() => {
    if (!editing || !onEditingChange) return
    onEditingChange(true)
    return () => onEditingChange(false)
  }, [editing, onEditingChange])
  const value = useMemo(() => ({ drafts, update: setDrafts }), [drafts])
  return <DraftContext value={value}>{children}</DraftContext>
}

export function useSettingsDraft(name: DraftName): [string | undefined, (draft: string | undefined, unsaved?: string) => void] {
  const { drafts, update } = useContext(DraftContext)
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
  return [draft?.text, change]
}
