import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { useDraftWarnings, type DraftEditor } from '../../../pages/shared/unsaved-text'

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

interface SettingsDraftState {
  readonly drafts: Drafts
  readonly editor: DraftEditor | null
  update(change: (current: Drafts) => Drafts): void
  trackSave(save: PendingSave): () => void
}

interface SettingsDraftsProps {
  children: ReactNode
  onEditingChange?(editing: boolean): void
  onResumeInstructions?(): void
}

const DraftContext = createContext<SettingsDraftState>({ drafts: {}, editor: null, update: () => undefined, trackSave: () => () => undefined })

/** 换设置页时保留草稿，离开设置前把会丢失的几项一起问清楚。 */
export function SettingsDrafts({ children, onEditingChange, onResumeInstructions }: SettingsDraftsProps) {
  const [drafts, setDrafts] = useState<Drafts>({})
  const [editor, setEditor] = useState<DraftEditor | null>(null)
  // 换页会卸载编辑器，提交仍在继续。回来后改的即使同名同字，也要算新的一稿。
  const [pending, setPending] = useState<readonly PendingSave[]>([])
  const names = Object.values(drafts)
    .filter((draft) => !pending.some((save) => save.draft === draft))
    .flatMap((draft) => draft?.unsaved ?? [])
  // 修改过程中可能暂时和原文一样，等客户关掉或保存编辑框再结束这次确认。
  const instructions = editor !== null || drafts.instructions?.unsaved !== undefined
  if (editor && drafts.instructions?.unsaved === undefined) names.unshift('自定义指令')
  const unsaved = names.join('、')
  const saving = [...new Set(pending.map((save) => save.label))].join('、')
  useDraftWarnings(unsaved, saving, instructions ? setEditor : undefined)
  useLayoutEffect(() => {
    if (editor) onResumeInstructions?.()
  }, [editor, onResumeInstructions])
  // 切到设置里的别页也还在编辑。外壳只需要知道是不是该等，不需要拿走草稿。
  const editing = drafts['display-name'] !== undefined || !!unsaved || !!saving
  useLayoutEffect(() => {
    if (!editing || !onEditingChange) return
    onEditingChange(true)
    return () => onEditingChange(false)
  }, [editing, onEditingChange])
  const value = useMemo<SettingsDraftState>(() => ({
    drafts,
    editor,
    update: setDrafts,
    trackSave(save) {
      setPending((current) => [...current, save])
      return () => setPending((current) => current.filter((entry) => entry !== save))
    },
  }), [drafts, editor])
  return <DraftContext value={value}>{children}</DraftContext>
}

export function useSettingsDraft(name: DraftName) {
  const { drafts, editor, update, trackSave } = useContext(DraftContext)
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
  return [draft?.text, change, editor, (label: string) => trackSave({ draft, label })] as const
}
