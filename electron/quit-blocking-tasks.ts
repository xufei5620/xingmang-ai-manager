import { cliCatalog, isProviderId } from './catalog'
import { externalClientNames, isExternalToolId } from './external-client-contract'
import type { InstallationQueueSnapshot } from './installation-queue'
import type { RendererRestartWork } from './ipc-contract'
import type { PendingChatDraft, PendingSettingsDraft, PendingSupportDraft } from './ui-bridge/core/close-window-contract'
import { updateInstallLaunchTimeoutCode, type UpdateSnapshot } from './updater'
import { isUpdateBelowRequiredVersion } from './versions'

export interface InterruptibleInstallTask {
  /** 队列 key，只用于日志与测试，不面向用户。 */
  key: string
  /** 面向用户的一句话，例如「正在安装 Claude Code」。 */
  description: string
  /** 队列里同类任务的总数，含正在跑的那一个。 */
  count: number
}

const cliInstallPrefix = 'cli:install:'
const externalClientInstallPrefix = 'external-client:install:'

/**
 * 安装类任务被打断不会留下半成品（I11 的原子替换），但已经下载的几十兆白费，
 * 下次打开首页显示的还是旧版本，用户会以为「更新没成功」。所以只有这一类
 * 值得在退出前拦一下；启动 CLI、打开桌面端、卸载都只是拉起进程或删目录，
 * 被打断没有后果，不该拦住退出。
 *
 * Git 和 WorkBuddy、Claude Desktop、OpenCode 三个客户端同样算安装类：Windows 上装完
 * Claude Code 会接着装 Git，进度条还在走，客户最容易这时退出；三个客户端交给 winget 或
 * 官方安装程序去装，那一步被打断还可能留下装了一半的程序，不止白下。Antigravity 命令行和
 * 桌面端也是先下几十到几百兆再装（antigravity-service.ts 的 antigravityInstallQueueKey），
 * 名字和首页那两张卡一样。防睡（install-keep-awake.ts）认的也是这几类，两边要一起改，
 * 不然就成了「电脑不睡了，退出却不拦」。
 */
function describeInstallTask(key: string): string | null {
  if (key === 'runtime:node') return '正在安装 Node.js 运行环境'
  if (key === 'runtime:python') return '正在安装 Python 运行环境'
  if (key === 'runtime:git') return '正在安装 Git'
  if (key === 'runtime:harness') return '正在安装 DeepSeek'
  if (key === 'desktop:codex:install') return '正在安装 Codex 桌面端'
  if (key === 'antigravity:install:cli') return '正在安装 Antigravity 命令行'
  if (key === 'antigravity:install:desktop') return '正在安装 Antigravity'
  if (key.startsWith(externalClientInstallPrefix)) {
    const tool = key.slice(externalClientInstallPrefix.length)
    return isExternalToolId(tool) ? `正在安装 ${externalClientNames[tool]}` : null
  }
  if (!key.startsWith(cliInstallPrefix)) return null
  const provider = key.slice(cliInstallPrefix.length)
  return isProviderId(provider) ? `正在安装 ${cliCatalog[provider].name}` : null
}

export function resolveInterruptibleInstallTask(
  snapshot: InstallationQueueSnapshot,
): InterruptibleInstallTask | null {
  const keys = [...snapshot.activeKeys, ...snapshot.pendingKeys]
  let first: InterruptibleInstallTask | null = null
  let count = 0
  for (const key of keys) {
    const description = describeInstallTask(key)
    if (!description) continue
    count += 1
    // 排在最前面的那个是用户正在盯着的进度条，名字用它的。
    if (!first) first = { key, description, count }
  }
  return first ? { ...first, count } : null
}

/**
 * 重启装更新会停下、重开以后又不会自己接着做的事（D10）。聊天、视频剪辑的拼片和画分镜图在界面里跑，由界面报上来；
 * 画布出图在主进程里，宿主自己看。交给服务端在生成的视频不算：重开以后会接着取回来。
 * 「立即重启」电脑停下的也是这几样，用同一句问（confirmWindowsRestartWork）。
 */
export type UnfinishedRestartWork = RendererRestartWork | 'canvas'

// 顺序和单子上那句一样；只列真在跑的那几样。
const unfinishedRestartWorkPhrases: ReadonlyArray<readonly [UnfinishedRestartWork, string]> = [
  ['chat', '对话仍在回复或生成图片'],
  ['video-compose', '视频剪辑仍在合成'],
  // 分镜图跟对话出图走同一份出图服务，停了不收，钱可能已经扣了（yoyo 2026-12-09 同意「分镜图也问」）。
  ['video-image', '视频剪辑仍在生成分镜图片'],
  ['canvas', '画布仍在生成'],
]

export interface UnfinishedRestartWorkPrompt {
  /** 这次点到名的那几样，只用于日志与测试。 */
  kinds: UnfinishedRestartWork[]
  message: string
  detail: string
  /** 0 = 等它做完（这次不装，新版本留着），1 = 仍然重启。 */
  buttons: [string, string]
}

/** 1.0 各领域报上来还在做的活（bootstrap/ui-domains）。同一种写成一句，数加在一起。 */
export interface UnfinishedDomainWork {
  readonly label: string
  readonly count: number
  readonly mayCost: boolean
  /** 写好的消息，不是在做的任务，等不来「完成」：`unsent` 退出就没了；`maybe-sent` 可能已经发出，不能叫客户重发。 */
  readonly message?: 'unsent' | 'maybe-sent'
  /** 客户做好了、还没存上的东西，也等不来「完成」，退出就没了。 */
  readonly unsaved?: true
  readonly keepsRunning?: number
  /** 关掉软件也不丢、下次打开接着做的那几项，见 stoppedByQuit。 */
  readonly resumesNextTime?: number
}

/**
 * 退出、重启、关窗口那几问只看这一份。卡片上写着「提交后可以关掉软件，下次打开接着取」，
 * 再说「现在退出将停止」就自相矛盾，客户会守着不敢关。
 */
export function stoppedByQuit(work: readonly UnfinishedDomainWork[]): UnfinishedDomainWork[] {
  return work.flatMap(({ resumesNextTime = 0, ...entry }) => {
    const count = entry.count - resumesNextTime
    return count > 0 ? [{ ...entry, count }] : []
  })
}

function describeDomainWork(work: Iterable<UnfinishedDomainWork>): string[] {
  const counts = new Map<string, number>()
  for (const { label, count, message, unsaved } of work) if (!message && !unsaved) counts.set(label, (counts.get(label) ?? 0) + count)
  return [...counts].map(([label, count]) => `${label}还有 ${count} 项未完成`)
}

export const supportDraftLabels: Readonly<Record<PendingSupportDraft, string>> = {
  text: '客服草稿文字',
  screenshot: '客服截图',
  both: '客服截图和未保存的文字',
}

const mailDraftLabel = '邮件回复或过滤关键词'

export function mailDraftWork() {
  return { label: mailDraftLabel, count: 1, mayCost: false, unsaved: true as const }
}

const automationDraftLabel = '自动任务草稿'

export function automationDraftWork() {
  return { label: automationDraftLabel, count: 1, mayCost: false, unsaved: true as const }
}

const chatDraftLabels: Readonly<Record<PendingChatDraft, string>> = {
  text: '对话草稿中未保存的文字',
  attachment: '对话中的临时附件',
  both: '对话草稿中未保存的文字和临时附件',
}

export function chatDraftWork(draft: PendingChatDraft) {
  return { label: chatDraftLabels[draft], count: 1, mayCost: false, unsaved: true as const }
}

export const settingsDraftLabels: Readonly<Record<PendingSettingsDraft, string>> = {
  nickname: '昵称',
  instructions: '自定义指令',
  both: '昵称和自定义指令',
}

export function describeSettingsDraftLoss(label: string, action: '退出' | '重启'): string {
  return `${label}还没保存，${action}后会丢失。`
}

const unsavedWorksLabel = '生成好的作品'

/**
 * 已经付过钱、还没存进素材文件夹的作品：只在内存里，退出就没了，退出登录、换账号还留着。
 * 扣费在它自己那句里说，不写 `mayCost`，免得别的任务跟着被说成可能扣费。
 */
export function unsavedWorks(count: number, ofOtherAccounts = 0) {
  return { label: unsavedWorksLabel, count, mayCost: false, unsaved: true as const, ...(ofOtherAccounts > 0 ? { keepsRunning: ofOtherAccounts } : {}) }
}

export function countUnsavedWorks(work: readonly UnfinishedDomainWork[]): number {
  return work.reduce((total, { label, count, unsaved }) => total + (unsaved && label === unsavedWorksLabel ? count : 0), 0)
}

/** 关窗口时界面自己画的那个框里也要这一句，见 main.ts。 */
export function describeUnsavedWorks(work: readonly UnfinishedDomainWork[], action: '退出' | '重启'): string {
  const count = countUnsavedWorks(work)
  return count > 0 ? `有 ${count} 件${unsavedWorksLabel}还没存进素材文件夹，${action}后就没了，重新生成会再扣费。素材文件夹能用以后会自动存好。` : ''
}

function describeUnsaved(work: readonly UnfinishedDomainWork[], action: '退出' | '重启'): string[] {
  return work.flatMap(({ label, count, unsaved }) => {
    if (!unsaved || count <= 0) return []
    if (label === unsavedWorksLabel) return [describeUnsavedWorks([{ label, count, mayCost: false, unsaved }], action)]
    if (label === mailDraftLabel) return [`${label}还没保存，${action}后会丢失。请先复制回复或添加关键词。`]
    if (label === automationDraftLabel) return [`${label}还没保存，${action}后会丢失。请先复制任务内容。`]
    if (Object.values(settingsDraftLabels).includes(label)) return [describeSettingsDraftLoss(label, action)]
    // 客服截图只在内存里，没有“存好”按钮。
    if (Object.values(supportDraftLabels).includes(label)) return [`${label}在${action}后不会保留，请先回到帮助与客服复制。`]
    if (Object.values(chatDraftLabels).includes(label)) {
      const keep = label === chatDraftLabels.text ? '复制原文' : label === chatDraftLabels.attachment ? '另存截图等附件' : '复制原文、另存截图等附件'
      if (action === '退出' && label !== chatDraftLabels.attachment) return [`${label}在退出后不会保留。请取消退出，先${keep}。`]
      return [`${label}在${action}后不会保留，请先${keep}。`]
    }
    return [`有 ${count} 个${label}还没存上，${action}后就没了，请先回去存好。`]
  })
}

/** 退出、重启就没了的东西，没有时返回 null。关窗口时的系统框选了退出不再问第二遍，也用这一份（main.ts）。 */
export function describeNotKept(work: readonly UnfinishedDomainWork[], action: '退出' | '重启'): string | null {
  function countMessages(message: UnfinishedDomainWork['message']): number {
    return work.reduce((total, entry) => total + (entry.message === message ? entry.count : 0), 0)
  }
  const unsent = countMessages('unsent')
  const maybeSent = countMessages('maybe-sent')
  const sentences = [
    ...(unsent > 0 ? [`还有 ${unsent} 条消息没有发送，${action}后不会保留，请先复制。`] : []),
    ...(maybeSent > 0 ? [`有 ${maybeSent} 条消息可能已经发出，请先查看对话。`] : []),
    ...describeUnsaved(work, action),
  ]
  return sentences.length > 0 ? sentences.join('') : null
}

/** 关窗选退出后不再弹系统确认框，不能只把安装和付费任务合成一个总数。 */
export function buildCloseWindowWarning(work: readonly UnfinishedDomainWork[], installing: boolean): string | undefined {
  const cost = work.some(({ count, mayCost }) => count > 0 && mayCost) ? '正在进行的任务可能已扣费。' : ''
  const install = installing ? '安装会中断，下次需要重新下载并安装。' : ''
  return (cost + install) || undefined
}

/** 重启装更新前那一问（D10）。一样都没在跑时返回 null，不问。 */
export function buildUnfinishedRestartWorkPrompt(running: Iterable<UnfinishedRestartWork>, domainWork: readonly UnfinishedDomainWork[] = []): UnfinishedRestartWorkPrompt | null {
  const present = new Set(running)
  const listed = unfinishedRestartWorkPhrases.filter(([kind]) => present.has(kind))
  const phrases = [...listed.map(([, phrase]) => phrase), ...describeDomainWork(domainWork)]
  const notKept = describeNotKept(domainWork, '重启')
  if (phrases.length === 0) return notKept === null ? null : { kinds: [], message: domainWork.some(({ message }) => message) ? '仍有消息未处理' : '还有内容没存上', detail: notKept, buttons: ['取消', '仍然重启'] }
  const last = phrases[phrases.length - 1]
  const sentence = phrases.length === 1 ? last : `${phrases.slice(0, -1).join('，')}，或${last}`
  return {
    kinds: listed.map(([kind]) => kind),
    message: '仍有任务未完成',
    detail: `${sentence}。现在重启将停止这些任务${listed.length > 0 ? '，生成中的图片可能已产生扣费' : domainWork.some(({ mayCost }) => mayCost) ? '，可能已产生扣费' : ''}。${notKept ?? ''}`,
    buttons: ['等待完成', '仍然重启'],
  }
}

export interface UpdateRestartConfirmation {
  installTask(): InterruptibleInstallTask | null
  /** 「还在安装」那一问；true = 仍然退出。 */
  confirmInstall(task: InterruptibleInstallTask): Promise<boolean>
  unfinishedWork(): UnfinishedRestartWorkPrompt | null
  /** 「还有任务没做完」那一问；true = 仍然重启。 */
  confirmWork(prompt: UnfinishedRestartWorkPrompt): Promise<boolean>
  log(event: string, message: string): void
}

/**
 * 更新页「重启并安装」、托盘「重启并安装」、跳框里的「现在安装」都先过这里：true = 照常装。
 * 先问工具在装，再问聊天、视频剪辑、画布在做的事。两问说的是不同的东西会被停下，所以都问；
 * 哪一问点了「继续安装」「等待完成」，这次就不装，新版本留着（已知31、D10）。
 */
export async function confirmUpdateRestart(steps: UpdateRestartConfirmation): Promise<boolean> {
  const task = steps.installTask()
  if (task) {
    steps.log('install.install-in-progress', `重启安装更新前确认：${task.key}`)
    if (!await steps.confirmInstall(task)) {
      steps.log('install.postponed', '还有工具在装，这次不装新版本，新版本留着')
      return false
    }
  }
  const work = steps.unfinishedWork()
  if (!work) return true
  steps.log('install.work-in-progress', `重启安装更新前确认：${work.kinds.join(',')}`)
  if (!await steps.confirmWork(work)) {
    steps.log('install.postponed', '还有任务没做完，这次不装新版本，新版本留着')
    return false
  }
  return true
}

export interface WindowsRestartConfirmation {
  /** 安装队列里还有事（装、卸、打开工具都算）：重启这次本来就发不出去（runtime-install-service.ts 的 restartWindows）。 */
  queueBusy(): boolean
  unfinishedWork(): UnfinishedRestartWorkPrompt | null
  /** 「还有任务没做完」那一问；true = 仍然重启。 */
  confirmWork(prompt: UnfinishedRestartWorkPrompt): Promise<boolean>
  log(event: string, message: string): void
}

/** 经典界面的重启框已提醒保存文件。1.0 从按钮直达，整机重启和未完成的任务要合在同一问里。 */
export async function confirmWindowsRestartWork(steps: WindowsRestartConfirmation, source: 'dialog' | 'button' = 'dialog'): Promise<boolean> {
  if (steps.queueBusy()) return source === 'dialog'
  const work = steps.unfinishedWork()
  if (work) steps.log('restart.work-in-progress', `重启电脑前确认：${work.kinds.join(',')}`)
  const reminder = '请先保存其他软件里的文件。确认后，电脑将在约 15 秒后重启。'
  const prompt: UnfinishedRestartWorkPrompt | null = source === 'dialog' ? work : {
    kinds: work?.kinds ?? [],
    message: '要重启整台电脑吗？',
    detail: work ? `${reminder}\n${work.detail}` : reminder,
    buttons: work?.buttons ?? ['取消', '重启电脑'],
  }
  if (prompt && !await steps.confirmWork(prompt)) {
    steps.log('restart.postponed', work ? '还有任务没做完，这次不重启电脑' : '已取消重启电脑')
    return false
  }
  return true
}

export interface ChatReplyQuitPrompt {
  message: string
  /** 0 = 等待完成（这次不退），1 = 仍然退出。 */
  buttons: [string, string]
}

/**
 * 退出时聊天还在回复那一问（D39）。回复在主进程里请求、在界面里一段段收，进程一关就断了，重开以后
 * 也不会接着说完；已经说出来的那部分出字时隔两秒就存（useChatController.ts），停下的是后面那截。
 * 判断跟重启装更新用同一份（D10 的 'chat'，界面报上来的「对话还在回复或出图」），不另算忙闲。
 * 出图时退出同样会中断、钱可能已经扣了，所以字里带上出图和扣费，跟重启那一问说法一致
 * （yoyo 2026-12-09 同意「退出提示补出图」）。
 */
export function buildChatReplyQuitPrompt(running: Iterable<UnfinishedRestartWork>, domainWork: readonly UnfinishedDomainWork[] = []): ChatReplyQuitPrompt | null {
  const others = describeDomainWork(domainWork).join('，')
  const notKept = describeNotKept(domainWork, '退出')
  const prompt = mergeQuitPrompt(buildRendererQuitPrompt(running), others, domainWork)
  if (notKept === null) return prompt
  const editing = domainWork.some(({ label, count, unsaved }) => unsaved && count > 0 && Object.values(settingsDraftLabels).includes(label))
  return {
    message: prompt ? `${prompt.message}\n${notKept}` : notKept,
    buttons: editing ? ['继续编辑', '仍然退出'] : prompt?.buttons ?? ['取消', '仍然退出'],
  }
}

function mergeQuitPrompt(prompt: ChatReplyQuitPrompt | null, others: string, domainWork: readonly UnfinishedDomainWork[]): ChatReplyQuitPrompt | null {
  if (!others) return prompt
  // 一次只弹一个框：对话那句后面接着说，点「仍然退出」就是都停。
  if (prompt) return { ...prompt, message: `${prompt.message}\n${others}，也会一起停止。` }
  return { message: `${others}，现在退出将停止${domainWork.some(({ mayCost }) => mayCost) ? '，可能已产生扣费' : ''}。`, buttons: ['等待完成', '仍然退出'] }
}

function buildRendererQuitPrompt(running: Iterable<UnfinishedRestartWork>): ChatReplyQuitPrompt | null {
  const present = new Set(running)
  if (present.has('chat')) return { message: '对话仍在回复或生成图片，现在退出将中断本次生成，生成图片可能已产生扣费。', buttons: ['等待完成', '仍然退出'] }
  // 视频剪辑画分镜图：主进程跟着关，图收不回来，所以写「中止」（yoyo 2026-12-09 同意「分镜图也问」）。
  // 跟对话同时在跑时只问对话那一句，一次只弹一个框。
  if (present.has('video-image')) return { message: '视频剪辑仍在生成分镜图片，现在退出将中止生成，可能已产生扣费。', buttons: ['等待完成', '仍然退出'] }
  return null
}

/** none = 没有要拦的，接着看下好的更新；quit = 问过了、点了「仍然退出」；cancel = 这次不退。 */
export type QuitInterruptionAnswer = 'none' | 'quit' | 'cancel'

export interface QuitInterruptionConfirmation {
  installTask(): InterruptibleInstallTask | null
  /** 「还在安装」那一问；true = 仍然退出。 */
  confirmInstall(task: InterruptibleInstallTask): Promise<boolean>
  chatReply(): ChatReplyQuitPrompt | null
  /** 「正在回复」那一问；true = 仍然退出。 */
  confirmChatReply(prompt: ChatReplyQuitPrompt): Promise<boolean>
  log(event: string, message: string): void
}

/**
 * 托盘、菜单「退出」和「直接退出」偏好放行前，先问会被打断的事：工具在装（已知31），聊天在回复（D39）。
 * 两问说的是不同的东西会被停下，跟重启装更新一样都问；哪一问点了「继续安装」「等待完成」这次就不退。
 * 问过的人不再接着被问要不要顺手装更新（返回 quit），下好的更新留到下次。
 */
export async function confirmQuitInterruptions(steps: QuitInterruptionConfirmation): Promise<QuitInterruptionAnswer> {
  let asked = false
  const task = steps.installTask()
  if (task) {
    steps.log('quit.install-in-progress', `退出前确认：${task.key}`)
    if (!await steps.confirmInstall(task)) return 'cancel'
    asked = true
  }
  // 安装那一问可能要好几分钟才有人答，回复在不在出字等答完再看。
  const reply = steps.chatReply()
  if (reply) {
    steps.log('quit.chat-replying', '退出前确认：聊天还在回复')
    if (!await steps.confirmChatReply(reply)) return 'cancel'
    asked = true
  }
  return asked ? 'quit' : 'none'
}

export interface InstallableUpdateOnQuit {
  /** 已经下载并校验过的版本号；快照里没有时为 null，文案要能少了它也说得通。 */
  version: string | null
  /** 这一版比本机旧：发布者撤回了本机这一版，装上是退回（updater.ts 的 rollback），说法要换（D11）。 */
  rollback: boolean
}

/**
 * 退出时值得问一句「顺手装上吗」的，只有「下载并校验完成、且这一份还没安装失败过」
 * 这一种状态。更新器刻意关掉了退出时自动安装（`updater.ts` 的 `autoInstallOnAppQuit
 * = false`），安装必须由用户点头才发生；而 `downloaded` 带着 `error` 说明安装器上一次
 * 已经启动过并失败了，`requestInstall` 不会再跑第二遍，再问一次只会得到一个什么都
 * 不做的「安装并退出」。
 */
export function resolveInstallableUpdateOnQuit(snapshot: UpdateSnapshot): InstallableUpdateOnQuit | null {
  if (snapshot.phase !== 'downloaded' || snapshot.error || snapshot.development) return null
  if (isUpdateBelowRequiredVersion(snapshot)) return null
  return { version: snapshot.availableVersion, rollback: snapshot.rollback === true }
}

/**
 * 马上要装的这个版本是不是一次退回。预告和跳框要先等几秒、等人停手，这期间快照可能已经换成
 * 别的版本：只有快照里下好的还是这一版时才算，对不上时按平时的说法（D11）。
 */
export function isRollbackInstall(snapshot: UpdateSnapshot | null, version: string): boolean {
  const installable = snapshot ? resolveInstallableUpdateOnQuit(snapshot) : null
  return installable !== null && installable.version === version && installable.rollback
}

/**
 * 退出时把下好的更新交给 Windows 的提权脚本以后（S01），等到不会再装的那一刻：授权窗口里点了「否」、
 * 交接失败、安装前发现安装包变了。这时落定，让退出照常走完。核对通过时由更新器自己发起退出，这里等不到
 * 结果也无妨，退出流程有自己的上限。install() 一开始会清掉旧的出错，所以调用时已经挂着的出错就是这一次的。
 */
export function waitForWindowsUpdateHandoff(updates: {
  getState(): UpdateSnapshot
  subscribe(listener: (snapshot: UpdateSnapshot) => void): () => void
}): Promise<void> {
  function settledBy(snapshot: UpdateSnapshot): boolean {
    return Boolean(snapshot.error) && (snapshot.failedStep === 'install' || snapshot.phase === 'error')
  }
  return new Promise((resolve) => {
    if (settledBy(updates.getState())) {
      resolve()
      return
    }
    let settled = false
    let unsubscribe: (() => void) | null = null
    unsubscribe = updates.subscribe((snapshot) => {
      if (settled || !settledBy(snapshot)) return
      settled = true
      unsubscribe?.()
      resolve()
    })
    if (settled) unsubscribe()
  })
}

/**
 * 退出时把下好的更新交给 Mac 的安装器以后，等它给结果：装得上它会自己退出重开，
 * 这里永远等不到；装不上（比如校验没通过）时更新器会把失败记在安装那一步，这时
 * 落定，让退出照常走完。安装看门狗 10 秒报的「没起来」不算：慢一点的 Mac 还在
 * 校验，这时退出就把它掐断了，交给退出流程自己的上限去等。
 */
export function waitForUpdateInstallFailure(updates: { subscribe(listener: (snapshot: UpdateSnapshot) => void): () => void }): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    let unsubscribe: (() => void) | null = null
    unsubscribe = updates.subscribe((snapshot) => {
      if (settled || snapshot.failedStep !== 'install' || !snapshot.error) return
      if (snapshot.error.code === updateInstallLaunchTimeoutCode) return
      settled = true
      unsubscribe?.()
      resolve()
    })
    if (settled) unsubscribe()
  })
}
