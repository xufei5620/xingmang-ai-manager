import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { useUnsavedText } from '../../../pages/shared/unsaved-text'

type DraftName = 'instructions' | 'display-name'
type Drafts = Readonly<Partial<Record<DraftName, string>>>

const DraftContext = createContext<{ readonly drafts: Drafts; set(name: DraftName, draft: string | undefined, unsaved?: string): void }>({ drafts: {}, set: () => undefined })

/** 改到一半去看别的页，回来还在。设置关掉、换了人就没了；字多的那一样给个名字，关之前先问一句。 */
export function SettingsDrafts({ children, onEditingChange }: { children: ReactNode; onEditingChange?(editing: boolean): void }) {
  const [drafts, setDrafts] = useState<Drafts>({})
  const [unsavedLabels, setUnsavedLabels] = useState<Readonly<Partial<Record<DraftName, string>>>>({})
  const set = useCallback((name: DraftName, draft: string | undefined, unsaved?: string) => {
    setDrafts((current) => ({ ...current, [name]: draft }))
    setUnsavedLabels((current) => current[name] === unsaved ? current : { ...current, [name]: unsaved })
  }, [])
  const unsaved = Object.values(unsavedLabels).find((label) => label !== undefined)
  useUnsavedText(unsaved ?? '', unsaved !== undefined)
  // 切到设置里的别页也还在编辑。外壳只需要知道是不是该等，不需要拿走草稿。
  const editing = drafts['display-name'] !== undefined || unsaved !== undefined
  useLayoutEffect(() => {
    if (!editing || !onEditingChange) return
    onEditingChange(true)
    return () => onEditingChange(false)
  }, [editing, onEditingChange])
  const value = useMemo(() => ({ drafts, set }), [drafts, set])
  return <DraftContext value={value}>{children}</DraftContext>
}

export function useSettingsDraft(name: DraftName): [string | undefined, (draft: string | undefined, unsaved?: string) => void] {
  const { drafts, set } = useContext(DraftContext)
  return [drafts[name], useCallback((draft, unsaved) => set(name, draft, unsaved), [name, set])]
}
