import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'

type DraftName = 'instructions' | 'display-name'
type Drafts = Readonly<Partial<Record<DraftName, string>>>

const DraftContext = createContext<{ readonly drafts: Drafts; set(name: DraftName, draft: string | undefined): void }>({ drafts: {}, set: () => undefined })

/** 改到一半去看别的页，回来还在。设置关掉、换了人就没了。 */
export function SettingsDrafts({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState<Drafts>({})
  const set = useCallback((name: DraftName, draft: string | undefined) => setDrafts((current) => ({ ...current, [name]: draft })), [])
  const value = useMemo(() => ({ drafts, set }), [drafts, set])
  return <DraftContext value={value}>{children}</DraftContext>
}

export function useSettingsDraft(name: DraftName): [string | undefined, (draft: string | undefined) => void] {
  const { drafts, set } = useContext(DraftContext)
  return [drafts[name], useCallback((draft) => set(name, draft), [name, set])]
}
