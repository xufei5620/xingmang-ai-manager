import type { TeamworkStartDraft } from '../../../../core/teamwork-contract'
import type { ComposerProvider, ComposerSelection } from '../../../pages/home/types'
import type { UiDomainApis } from '../../bridge'
import { chosenOptions, emptyChoice, settleHomeChoice, type ChatChoice } from '../../chat/provider-options'
import { startDraftSaveFailure } from '../../group-chat/start-draft'
import { createObservable } from '../../observable'

type DraftDomain = Pick<UiDomainApis['teamwork'], 'readStartDraft' | 'saveStartDraft'>

export interface TeamworkStartDraftState extends Pick<TeamworkStartDraft, 'text' | 'folder' | 'missingFolder'> {
  /** 由谁来拆任务。没选过的由页面推荐。 */
  readonly coordinatorId?: string
  /** 在这一页给各家改过的型号和权限，只用在分工上，首页记着的默认不动。 */
  readonly changes: Readonly<Record<string, Partial<ChatChoice>>>
  /** 上次没写完的还没读回来，先不让写，免得盖掉。 */
  readonly reading: boolean
}

export type TeamworkStartDraftKeeper = ReturnType<typeof createTeamworkStartDraftKeeper>

const blank: Omit<TeamworkStartDraftState, 'reading'> = { text: '', folder: null, changes: {} }

/** `base` 是首页记着的那一份，可能晚一点才读到。没在这一页改过的照它的来。 */
export function teamworkChoice(provider: ComposerProvider, base: ChatChoice | undefined, changes: TeamworkStartDraftState['changes']): ChatChoice | undefined {
  const own = changes[provider.id]
  return own ? settleHomeChoice(provider, { ...base ?? emptyChoice, ...own }) : base
}

/** 「多 AI 分工」那一页写了一半的，跟首页的输入框各是各的。每改一次就交给主进程存，关掉再开也在。 */
export function createTeamworkStartDraftKeeper(changed?: () => void) {
  const draft = createObservable<TeamworkStartDraftState>({ ...blank, reading: true })
  let connection: { readonly domain: DraftDomain; notify(text: string): void } | undefined
  let loaded = false
  let notSaved = false
  let lastSave: object | undefined
  /** 点开始那一刻的内容用那一次的编号：开成以后，晚到的同一份主进程认得出来。再改就换一个。 */
  let requestId: string = crypto.randomUUID()
  let submitted: string | undefined

  async function read(from: NonNullable<typeof connection>): Promise<void> {
    let result: Awaited<ReturnType<DraftDomain['readStartDraft']>> | undefined
    try {
      result = await from.domain.readStartDraft()
    } catch {
      // 原始错误可能带路径，不给客户看。
    }
    if (connection !== from || loaded) return
    if (result?.ok) {
      loaded = true
      const saved = result.data
      draft.setState((current) => ({ ...current, ...(saved && !current.text ? { text: saved.text, folder: saved.folder, missingFolder: saved.missingFolder } : {}), reading: false }))
      return
    }
    // 登录续期时旧接口接不住，新接口接上以后再读一次。
    draft.setState((current) => ({ ...current, reading: false }))
    if (result?.error.code !== 'ACCOUNT_SWITCHED') from.notify('上次没写完的分工暂时读不出来')
  }

  async function save(): Promise<void> {
    const saving = lastSave = {}
    changed?.()
    const from = connection
    const { text, folder, missingFolder } = draft.getState()
    let result: Awaited<ReturnType<DraftDomain['saveStartDraft']>> | undefined
    try {
      result = await from?.domain.saveStartDraft({ clientRequestId: requestId, text, folderId: folder?.folderId ?? null, ...(missingFolder !== undefined && { missingFolder }) })
    } catch {
      // 同上。
    }
    // 只让最后一版的结果说话。没存成的只提醒一次，存成以后再没存成才再说。
    if (lastSave !== saving) return
    lastSave = undefined
    const told = notSaved
    notSaved = !result?.ok
    changed?.()
    if (result?.ok || told || !from || result?.error.code === 'ACCOUNT_SWITCHED') return
    from.notify(startDraftSaveFailure)
  }

  function change(update: Partial<Pick<TeamworkStartDraftState, 'text' | 'folder' | 'missingFolder'>>): void {
    if (requestId === submitted) requestId = crypto.randomUUID()
    draft.setState((current) => ({ ...current, ...update }))
    void save()
  }

  function selectFolder(folder: TeamworkStartDraftState['folder']): void {
    change({ folder, missingFolder: undefined })
  }

  return {
    getState: draft.getState,
    subscribe: draft.subscribe,
    /** 登录好、续期以后各接一次。没读过的读回来，没存成的再存一次。 */
    connect(domain: DraftDomain, notify: (text: string) => void): () => void {
      const from = connection = { domain, notify }
      if (!loaded) void read(from)
      else if (notSaved) void save()
      return () => { if (connection === from) connection = undefined }
    },
    setText: (text: string) => change({ text }),
    selectFolder,
    dismissMissing: () => change({ missingFolder: undefined }),
    chooseCoordinator(coordinatorId: string) {
      draft.setState((current) => ({ ...current, coordinatorId }))
    },
    changeSelection(provider: ComposerProvider, update: Partial<ComposerSelection>) {
      draft.setState((current) => ({
        ...current, coordinatorId: provider.id,
        changes: { ...current.changes, [provider.id]: { ...current.changes[provider.id], ...chosenOptions(provider, update) } },
      }))
    },
    /** 就要拿这一份去开始了。 */
    submit(clientRequestId: string) {
      requestId = submitted = clientRequestId
      void save()
    },
    /** 开成了。只清掉交出去的，等着的时候另写、另选的都留着。 */
    accepted(text: string, folderId: string | null) {
      const current = draft.getState()
      const folder = current.folder?.folderId === folderId ? null : current.folder
      if (current.text !== text) return change({ folder })
      draft.setState((state) => ({ ...state, coordinatorId: undefined, changes: {} }))
      change({ text: '', folder })
    },
    saving: () => lastSave !== undefined,
    /** 最后一版没存成，现在退出就没了。 */
    atRisk: () => notSaved && draft.getState().text.trim() !== '',
  }
}
