import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { PendingSettingsDraft } from '../../../../core/close-window-contract'
import { SettingsSubdialog } from '../../../pages/settings/SettingsSubdialog'
import { useDraftWarnings, type DraftEditor } from '../../../pages/shared/unsaved-text'
import { Button } from '../../../ui/controls'
import { OverlayRootContext } from '../../../ui/Popover'
import type { UnsavedWork } from '../../unsaved-work'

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

interface UpdateEditor {
  readonly place: DraftEditor
  readonly offered: PendingSettingsDraft
  readonly selected: PendingSettingsDraft
  readonly unsaved: string
}

interface SettingsDraftState {
  readonly drafts: Drafts
  readonly nicknameInput?: RefObject<HTMLInputElement | null>
  readonly editor: UpdateEditor | null
  readonly closeReopenedEditor?: () => void
  update(change: (current: Drafts) => Drafts): void
  trackSave(save: PendingSave): () => void
}

interface SettingsDraftsProps {
  children: ReactNode
  trackSettingsDraft?: UnsavedWork['trackSettingsDraft']
  inProfile?: boolean
  onResumeNickname?(): void
  onEditingChange?(editing: boolean): void
  onResumeInstructions?(): void
}

const DraftContext = createContext<SettingsDraftState>({ drafts: {}, editor: null, update: () => undefined, trackSave: () => () => undefined })

/** 换设置页时保留草稿，离开设置前把会丢失的几项一起问清楚。 */
export function SettingsDrafts({ children, onEditingChange, onResumeInstructions, onResumeNickname, inProfile, trackSettingsDraft }: SettingsDraftsProps) {
  const [drafts, setDrafts] = useState<Drafts>({})
  const nicknameInput = useRef<HTMLInputElement>(null)
  const [editor, setEditor] = useState<UpdateEditor | null>(null)
  const [reopened, setReopened] = useState(false)
  // 换页会卸载编辑器，提交仍在继续。回来后改的即使同名同字，也要算新的一稿。
  const [pending, setPending] = useState<readonly PendingSave[]>([])
  const names = Object.values(drafts)
    .filter((draft) => !pending.some((save) => save.draft === draft))
    .flatMap((draft) => draft?.unsaved ?? [])
  // 退出时只交代会丢的项目。保存还没回话时也要保留提醒，换设置页不能撤掉它。
  const nickname = !!drafts['display-name']?.unsaved
  const custom = !!drafts.instructions?.unsaved
  const draft = nickname ? (custom ? 'both' : 'nickname') : custom ? 'instructions' : undefined
  // 改回原文或提交昵称时，重新登记离开提醒会卸载更新框里的编辑器。等它关掉再按最新草稿登记。
  const offered = editor?.offered ?? draft
  const unsaved = editor?.unsaved ?? names.join('、')
  const saving = editor ? '' : [...new Set(pending.map((save) => save.label))].join('、')
  const resumeUpdate = useCallback((place: DraftEditor | null) => {
    setEditor(place && offered ? { place, offered, selected: offered, unsaved } : null)
  }, [offered, unsaved])
  useDraftWarnings(unsaved, saving, offered ? resumeUpdate : undefined)
  const resume = useRef<() => void>(() => undefined)
  useLayoutEffect(() => {
    resume.current = () => {
      if (editor) return
      if (nickname && (inProfile || !custom)) {
        // 重新打开当前页会重新联网读资料，掉线时反而看不到正在改的昵称。
        if (nicknameInput.current) nicknameInput.current.focus()
        else onResumeNickname?.()
      } else if (custom) {
        setReopened(true)
        onResumeInstructions?.()
      }
    }
  })
  // 从一项变两项时先登记新状态，再撤掉旧的，中间不能告诉主进程“没有草稿”。
  const stopTracking = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    const previous = stopTracking.current
    stopTracking.current = draft && trackSettingsDraft?.(draft, () => resume.current())
    previous?.()
  }, [draft, trackSettingsDraft])
  useLayoutEffect(() => () => stopTracking.current?.(), [])
  useLayoutEffect(() => {
    if (editor?.selected === 'nickname' && !inProfile) onResumeNickname?.()
    if (editor?.selected === 'instructions') onResumeInstructions?.()
  }, [editor, inProfile, onResumeNickname, onResumeInstructions])
  // 切到设置里的别页也还在编辑。外壳只需要知道是不是该等，不需要拿走草稿。
  const editing = drafts['display-name'] !== undefined || !!unsaved || !!saving
  useLayoutEffect(() => {
    if (!editing || !onEditingChange) return
    onEditingChange(true)
    return () => onEditingChange(false)
  }, [editing, onEditingChange])
  const value = useMemo<SettingsDraftState>(() => ({
    drafts,
    nicknameInput,
    editor,
    closeReopenedEditor: reopened ? () => setReopened(false) : undefined,
    update: setDrafts,
    trackSave(save) {
      setPending((current) => [...current, save])
      return () => setPending((current) => current.filter((entry) => entry !== save))
    },
  }), [drafts, editor, reopened])
  return (
    <DraftContext value={value}>
      {children}
      {editor?.selected === 'both' && (
        <OverlayRootContext value={editor.place.root}>
          <SettingsSubdialog label="选择要编辑的内容" width={400} top={250} className="small centered" onClose={editor.place.close} footer={(
            <>
              <Button onClick={() => setEditor({ ...editor, selected: 'nickname' })}>昵称</Button>
              <Button onClick={() => setEditor({ ...editor, selected: 'instructions' })}>自定义指令</Button>
            </>
          )}>
            <h2>选择要编辑的内容</h2>
            <p>保存一项后，另一项仍会保留。</p>
          </SettingsSubdialog>
        </OverlayRootContext>
      )}
    </DraftContext>
  )
}

export function useNicknameInput() {
  return useContext(DraftContext).nicknameInput
}

export function useSettingsDraft(name: DraftName) {
  const { drafts, editor, closeReopenedEditor, update, trackSave } = useContext(DraftContext)
  const root = useContext(OverlayRootContext)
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
  // 普通退出留在设置自己的弹层里。必须更新时仍沿用更新框交来的位置。
  const localEditor = name === 'instructions' && closeReopenedEditor && root ? { root, close: closeReopenedEditor } : null
  const selected = editor?.selected === 'nickname' ? 'display-name' : editor?.selected
  return [draft?.text, change, editor && selected === name ? editor.place : localEditor, (label: string) => trackSave({ draft, label })] as const
}
