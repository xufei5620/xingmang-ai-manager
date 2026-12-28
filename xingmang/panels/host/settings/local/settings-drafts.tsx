import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { useUnsavedText } from '../../../pages/shared/unsaved-text'

// 待补写的是已保存的那一稿。换设置页要保留，编辑或取消新草稿也不应把它清掉。
type DraftName = 'instructions' | 'instructions-retry' | 'display-name'
type Drafts = Readonly<Partial<Record<DraftName, string>>>

const DraftContext = createContext<{ readonly drafts: Drafts; set(name: DraftName, draft: string | undefined, unsaved?: string): void }>({ drafts: {}, set: () => undefined })

/** 改到一半去看别的页，回来还在。设置关掉、换了人就没了；字多的那一样给个名字，关之前先问一句。 */
export function SettingsDrafts({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState<Drafts>({})
  const [unsavedLabels, setUnsavedLabels] = useState<Readonly<Partial<Record<DraftName, string>>>>({})
  const set = useCallback((name: DraftName, draft: string | undefined, unsaved?: string) => {
    setDrafts((current) => current[name] === draft ? current : { ...current, [name]: draft })
    setUnsavedLabels((current) => current[name] === unsaved ? current : { ...current, [name]: unsaved })
  }, [])
  const unsaved = Object.values(unsavedLabels).find((label) => label !== undefined)
  useUnsavedText(unsaved ?? '', unsaved !== undefined)
  const value = useMemo(() => ({ drafts, set }), [drafts, set])
  return <DraftContext value={value}>{children}</DraftContext>
}

export function useSettingsDraft(name: DraftName): [string | undefined, (draft: string | undefined, unsaved?: string) => void] {
  const { drafts, set } = useContext(DraftContext)
  return [drafts[name], useCallback((draft, unsaved) => set(name, draft, unsaved), [name, set])]
}
