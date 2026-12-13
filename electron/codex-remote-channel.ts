// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

// 手机遥控 Codex 的渠道接口：飞书、微信这类聊天渠道只管「收消息、发消息」，配对、审批、
// 会话、脱敏、启停都在底座（codex-remote-service.ts）里做，两个渠道守的是同一条安全底线。
//
// Security posture shared by every channel: whoever can make the bound chat
// account send a message can make Codex act on this computer. The core
// therefore owns every decision -- who is bound, which approvals are pending,
// what text leaves the machine -- and a channel only translates between its
// platform and these shapes. A channel must never execute, approve or reply on
// its own, must never log message text (I13), and must hand the core only what
// it received from the platform.

/** 渠道列表。加一个渠道先加在这里，编译器会带着把工厂和界面补齐。 */
export const remoteChannelIds = ['feishu', 'weixin'] as const

export type RemoteChannelId = typeof remoteChannelIds[number]

export function isRemoteChannelId(value: unknown): value is RemoteChannelId {
  return typeof value === 'string' && (remoteChannelIds as readonly string[]).includes(value)
}

/**
 * 手机遥控卡飞书那块「打开飞书开放平台」交给浏览器的网址（YF-4）：开发者后台的应用列表，建机器人第 1 步就到这里。
 * 主窗口外链白名单（main.ts，I12 全等匹配）收的就是这一条，两边用同一个常量。
 */
export const feishuDeveloperConsoleUrl = 'https://open.feishu.cn/app'

/**
 * 「多久没消息就自动关」能选的时长，单位小时（YF-10，yoyo 2026-11-11 亲手打字「不自动关」「默认不关」）。
 * 不在这里面就是「不自动关」，也是缺省：设置里不存、快照里不带。
 */
export const remoteIdleCloseHours = [4, 12] as const

export type RemoteIdleCloseHours = typeof remoteIdleCloseHours[number]

export function isRemoteIdleCloseHours(value: unknown): value is RemoteIdleCloseHours {
  return typeof value === 'number' && (remoteIdleCloseHours as readonly number[]).includes(value)
}

/**
 * 「手机端使用的模型」单独选的型号（yoyo 2026-11-19「改」）。主进程只认长得像型号名的字串，免得渲染层塞进来的东西
 * 原样交给 Codex；能不能用由渲染层只列首页 Codex「默认模型」那张单来保证。不存 = 跟电脑上的 Codex 一样。
 */
export const remoteModelMaxLength = 128

export function isRemoteModel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= remoteModelMaxLength && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(value)
}

/**
 * 手机遥控的权限两档（yoyo 2026-11-22 亲手打字同意：「默认在干活的文件夹里看、改、跑命令都不问我，连网和改文件夹外面的才问」）。
 * 照 Codex 自己的两档：default = on-request + 工作区可写（跟电脑上的 Codex 一样），readOnly = on-request + 只读。
 * 没有「完全访问」：yoyo 同意的范围就到 default。设置里只在选了 readOnly 时才存，缺省是 default。
 */
export const remotePermissions = ['default', 'readOnly'] as const

export type RemotePermission = typeof remotePermissions[number]

export function isRemotePermission(value: unknown): value is RemotePermission {
  return typeof value === 'string' && (remotePermissions as readonly string[]).includes(value)
}

/** 平台给的发送人。userId 是平台里稳定的那个编号（飞书 open_id、微信 iLink 的用户编号）。 */
export interface RemotePeer {
  channel: RemoteChannelId
  userId: string
  /** 平台给的昵称，只用来在界面上认人，绝不参与判断是不是绑定的那个人。 */
  displayName?: string
}

interface RemoteInboundBase {
  peer: RemotePeer
  /** 只有一对一私聊为 true；群里来的消息底座一律丢掉。 */
  direct: boolean
  /**
   * 回这条消息要带的平台句柄（微信的 context_token、飞书的 message_id）。底座不解读它，
   * 往这个人回消息时原样交还 send()。没有就不填。
   */
  replyContext?: string
  /**
   * 平台记的发送时间（毫秒）。底座丢掉渠道开启前 1 分钟以上、或 10 分钟以前发的消息：星芒关着时
   * 发的指令不该在下次打开时突然执行。平台不给就不填，按收到的时间算。
   */
  sentAt?: number
  /**
   * 电脑上的时间比平台快多少毫秒（慢了是负数），渠道拿最近一次平台接口回应里的时间估的；估不出不填。
   * 电脑时间快了，刚发的消息也会被当成旧的丢掉（#1407 P3-5）：底座靠它认出这种情况，给手机回一句提醒。
   * 只用来决定回不回这句话，消息照样不执行，绝不拿它放行。
   */
  clockAheadMs?: number
}

export interface RemoteInboundText extends RemoteInboundBase {
  kind: 'text'
  /** 平台的消息编号，底座拿它去重（长轮询重连、飞书重投都会送重）。 */
  messageId: string
  text: string
}

/** 有按钮的渠道（飞书卡片）点了按钮。没按钮的渠道不用发这个：回「同意 3」这类文字由底座认。 */
export interface RemoteInboundApproval extends RemoteInboundBase {
  kind: 'approval'
  approvalId: string
  /** 按钮里原样带回来的 RemoteApprovalRequest.nonce；没带或认不出是 null，底座当失效的卡片。 */
  nonce: string | null
  decision: RemoteApprovalDecision
}

/**
 * 进度卡上点了「停止」（YF-15，只有能原地更新卡片的渠道有）。nonce 是卡片上按钮原样带回来的
 * RemoteProgressCard.stopNonce；认不出是 null，底座当上一轮留下的卡片。
 */
export interface RemoteInboundStop extends RemoteInboundBase {
  kind: 'stop'
  nonce: string | null
}

/**
 * 带图片的消息（YF-14）。images 是渠道自己认得的取图句柄，底座不解读、不进日志，核过是绑定的那个人以后
 * 才原样交还 fetchImage() 去取：陌生人发来的图连下载都不下载。text 是同一条消息里带的字（飞书富文本、
 * 微信图文一起发），没有就不填。
 */
export interface RemoteInboundImage extends RemoteInboundBase {
  kind: 'image'
  messageId: string
  images: string[]
  text?: string
}

/** 收到了渠道转不成文字、也不是图片的东西（语音、文件）。底座回一句只支持文字和图片，渠道不用自己回话。 */
export interface RemoteInboundUnsupported extends RemoteInboundBase {
  kind: 'unsupported'
  messageId: string
}

export type RemoteInbound = RemoteInboundText | RemoteInboundImage | RemoteInboundApproval | RemoteInboundStop | RemoteInboundUnsupported

/** 一条消息里最多认这么多张图（YF-14），也是攒着等下一句话的图最多几张。 */
export const remoteImagesPerPrompt = 5

/** 一张图最多这么大（YF-14），按取回来、解开以后的字节算。 */
export const remoteImageMaxBytes = 10 * 1024 * 1024

/**
 * 取图的结果（YF-14）。too-large：比 maxBytes 大；permission：平台说这个应用没开取图的权限（飞书）；
 * failed：别的原因（网断了、平台报错、解不开）。字节是平台给的原样，是不是图片由底座认。
 */
export type RemoteImageFetchResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: 'too-large' | 'permission' | 'failed' }

export type RemoteApprovalDecision = 'accept' | 'decline'

/**
 * Codex 要你同意的是哪一种事，手机上的标题跟着它走。command / terminal-input / network 都是 Codex 的
 * commandExecution 审批：分别是跑一条命令、往已经开着的程序里输入、连某个网站。
 */
export type RemoteApprovalKind = 'command' | 'terminal-input' | 'network' | 'file-change' | 'other'

/** 底座发出的审批请求，跟渠道无关。渠道自己决定画成按钮还是文字。 */
export interface RemoteApprovalRequest {
  /** 底座编的短编号（"1"、"2"…），重开星芒也接着数，过了 9999 回到 1；手机上回「同意 3」认的就是它。 */
  approvalId: string
  /**
   * 只对这一条有效的随机串。有按钮的渠道把它原样放进按钮、点了原样交回：底座只认编号和它都对上的点击，
   * 处理过的、超时的、星芒重开前发的旧卡片一律不认。没按钮的渠道不用管它。
   */
  nonce: string
  kind: RemoteApprovalKind
  /** 要跑的命令、要输入的内容、要连的网址或要改的文件，已脱敏；命令那几种一字不落，放不下的不问人直接拒。 */
  summary: string
  /** 工作目录，主目录已换成 ~。 */
  cwd?: string
  /** Codex 自己说的理由，已脱敏、已截断。 */
  reason?: string
}

export interface RemoteOutboundText {
  kind: 'text'
  /** 已脱敏、已按渠道的长度上限切好的纯文本。 */
  text: string
}

export interface RemoteOutboundApproval {
  kind: 'approval'
  request: RemoteApprovalRequest
  /** 底座写好的纯文字版（含「回 同意 1 / 拒绝 1」），没按钮的渠道直接发它。 */
  text: string
}

export type RemoteOutbound = RemoteOutboundText | RemoteOutboundApproval

/** 审批卡最后怎么样了（YK-8）：同意了、拒绝了（含「都拒绝」和发「停止」时一起拒掉的）、等到点没回自动拒绝的。 */
export type RemoteApprovalOutcome = 'accepted' | 'declined' | 'expired'

/** 进度卡上的一步（YF-15）：Codex 计划里的一条，字是 Codex 自己写的（已脱敏、已截短）。 */
export interface RemoteProgressStep {
  text: string
  status: 'completed' | 'inProgress' | 'pending'
}

/**
 * 底座发的进度（YF-15，yoyo 2026-11-11「进度改」），跟渠道无关。能原地更新卡片的渠道（飞书）画成一张卡，
 * 之后每次都更新同一张；没有这个本事的渠道底座改发文字，不会调到 sendProgress。
 */
export interface RemoteProgressCard {
  state: 'running' | 'done' | 'stopped' | 'failed'
  steps: RemoteProgressStep[]
  /** 「已经 N 分钟」那一行，只在 running 时有。 */
  elapsed?: string
  /** 「停止」按钮里带的随机串，只对这一轮有效，只在 running 时有。 */
  stopNonce?: string
}

export type RemoteChannelState =
  | 'stopped'
  | 'connecting'
  | 'connected'
  /** 凭据失效（微信令牌过期、飞书密钥被重置），要客户在电脑上重新登录或重新填。 */
  | 'needs-login'
  | 'error'

/**
 * 渠道停在哪一类毛病上（0.2.24 D23），电脑卡片按它在那句话旁边配按钮：credential = 凭据不对，要重新填；
 * connection-limit = 同一个应用在别处连着；other = 别的原因没连上。现在只有飞书填它，缺省 = 只摆那句话。
 */
export type RemoteChannelProblem = 'credential' | 'connection-limit' | 'other'

export interface RemoteChannelStatus {
  state: RemoteChannelState
  /** 能上屏的中文原因，不带平台原文里的令牌和消息内容。 */
  message?: string
  problem?: RemoteChannelProblem
  /**
   * error 时渠道已经自己停下、不会再自己连（飞书在别处连着、读不到凭据、一连就抛）：开关还开着，卡片照样摆那句话和
   * 「重新连接」，可手机上的消息已经收不到了，防睡不再为它挡着（YKS-12）。缺省 = 还在连或还在自己重试（微信长轮询出错退避）。
   */
  halted?: boolean
}

export interface RemoteChannelCapabilities {
  /** 能不能发带按钮的审批（飞书卡片）。 */
  approvalButtons: boolean
  /** 一条文本消息最多多少个字（按 JS 字符串长度算），底座据此切分。 */
  maxTextLength: number
}

export interface RemoteChannelHandlers {
  onInbound(message: RemoteInbound): void
  onStatus(status: RemoteChannelStatus): void
}

export interface RemoteChannelAdapter {
  readonly id: RemoteChannelId
  readonly capabilities: RemoteChannelCapabilities
  /** 连上平台开始收消息；断了自己重连。凭据不对时报 needs-login，不要无限重试。 */
  start(handlers: RemoteChannelHandlers): Promise<void>
  /** 停掉连接和所有定时器；可以重复调用。 */
  stop(): Promise<void>
  /**
   * 关遥控时先调（M14）：这一刻之前交给 send 的、还没发出去或者正等着重发的普通消息不再发，失败交回；
   * 这之后交给它的照常发（道别那句）。已经发出去、还在等平台回应的那一次收不回来。没有自动重发的渠道可以不实现。
   */
  cancelPendingSends?(): void
  /** 发一条消息给这个人；replyContext 是这个人最近一条入站消息带来的那个。失败就抛，底座记日志。 */
  send(peer: RemotePeer, message: RemoteOutbound, replyContext?: string): Promise<void>
  /**
   * 能原地更新的进度卡（YF-15，飞书有，微信没有）：发出去返回之后更新要用的句柄（飞书的 message_id）。
   * 两个都有才算有；失败就抛，底座记日志，下一次更新照样带着最新的样子。
   */
  sendProgress?(peer: RemotePeer, card: RemoteProgressCard): Promise<string>
  updateProgress?(handle: string, card: RemoteProgressCard): Promise<void>
  /**
   * 能原地改样子的审批卡（YK-8，飞书有，微信没有）：sendApproval 代替 send 发卡，交回句柄；处理过以后
   * updateApproval 把卡改成「已同意 / 已拒绝 / 没回，已自动拒绝」、去掉按钮。message.text 这时是不带
   * 「回 同意 N」那句的正文。两个都有才算有；失败就抛，底座记日志，手机上那句文字照样发。
   */
  sendApproval?(peer: RemotePeer, message: RemoteOutboundApproval): Promise<string>
  updateApproval?(handle: string, message: RemoteOutboundApproval, outcome: RemoteApprovalOutcome): Promise<void>
  /**
   * 取一张图（YF-14）：ref 是 RemoteInboundImage.images 里的一个。只许去平台自己那几个固定的 https 地址，
   * 读到 maxBytes 就停；不抛，失败按原因交回。没有这个方法的渠道收到图片当 unsupported 报。
   */
  fetchImage?(ref: string, maxBytes: number): Promise<RemoteImageFetchResult>
}

export type RemoteChannelLogLevel = 'info' | 'warn' | 'error'

/** 只许记事件名和不含消息正文、令牌的小字段（I13）。 */
export type RemoteChannelLogDetail = Record<string, string | number | boolean | null>

export interface RemoteChannelDependencies {
  /** 主进程给的 fetch（走系统代理，'manual' 重定向已修好）。请求一律用 codex-remote-http.ts。 */
  fetch: typeof fetch
  /** 读、写这个渠道自己的凭据（JSON 字符串，底座用 safeStorage 加密落盘）。 */
  readCredential(): Promise<string | null>
  writeCredential(value: string | null): Promise<void>
  log(level: RemoteChannelLogLevel, event: string, detail?: RemoteChannelLogDetail): void
  now(): number
  /** 星芒自己的版本号（app.getVersion()），渠道要在请求里报客户端版本时用。 */
  appVersion: string
}

// ---- 给界面的快照（codex-remote:get-state / codex-remote:state-changed）----
// 只放能上屏的东西：没有凭据原值，绑定的人只给昵称和平台编号的尾巴。

export interface CodexRemoteBoundPeerSnapshot {
  displayName?: string
  /** 平台编号的最后 4 位，让客户认得出是不是自己。 */
  userIdTail: string
  boundAt: number
}

export interface CodexRemotePairingSnapshot {
  code: string
  expiresAt: number
  /** 这个码发来过几次错的（D66 / YKS-21），只在电脑卡片上显示；没错过不填。 */
  failures?: number
  /**
   * 码挂了 1 分钟还没收到过私聊（YF-2）：nothing = 这次打开以后平台一条消息都没送来（多半是平台后台没配好），
   * group-only = 只收到过群里的。收到过私聊、还没满 1 分钟时不填。只在电脑卡片上说，手机那边照旧不回。
   */
  quiet?: 'nothing' | 'group-only'
}

export interface CodexRemoteChannelSnapshot {
  channel: RemoteChannelId
  hasCredential: boolean
  accountLabel: string | null
  enabled: boolean
  status: RemoteChannelStatus
  boundPeer: CodexRemoteBoundPeerSnapshot | null
  pairing: CodexRemotePairingSnapshot | null
  /** 上一个配对码错满次数作废了，还没重新开始配对、也没取消（D66 / YKS-21）。没有时不填。 */
  pairingLocked?: boolean
}

export type CodexRemoteTaskState = 'idle' | 'starting' | 'running' | 'waiting-approval'

/**
 * 手机上最近发来让 Codex 做的那一条（YF-13），电脑卡片上「最近一次」那行用。只给时间和结果，
 * 手机上发来的原话不上电脑卡片。
 */
export interface CodexRemoteLastRequestSnapshot {
  receivedAt: number
  state: 'running' | 'done' | 'failed' | 'stopped'
  /** 没做完时手机上收到的那句原因（大白话，已脱敏截短）；说不出原因时不填。 */
  reason?: string
}

export interface CodexRemoteSnapshot {
  /**
   * 每拼一次快照加一。操作的返回值和 state-changed 事件都是整份快照、到达先后不定，界面只收比手上新的那份。
   */
  revision: number
  /** 这台电脑现在能不能开遥控；不能时 unavailableReason 是上屏的原因（比如星芒以管理员身份运行）。 */
  available: boolean
  unavailableReason?: string
  /**
   * 能开遥控，而且这台 Windows 电脑登录的账号本身就带管理员权限（自带 Administrator、关了授权弹窗）：
   * Codex 在这里做的事也带管理员权限，卡片上提醒一句。不能开、不是这种账号时不带。
   */
  alwaysElevated?: boolean
  /** 凭据能不能存到下次打开（Linux 没有密钥环时只到这次关掉）。 */
  credentialPersistence: 'durable' | 'session-only' | 'unavailable'
  /** 主目录已换成 ~ 的工作文件夹（正在用的那个）；没选是 null。 */
  workspaceDirectory: string | null
  /**
   * 电脑上加过的全部文件夹（YF-19），主目录已换成 ~，按加的先后，含正在用的那个；手机上「文件夹 2」认的就是这个次序。
   * 缺省 = 只有 workspaceDirectory 那一个。
   */
  workspaces?: string[]
  task: CodexRemoteTaskState
  pendingApprovals: number
  /** 「打开星芒时自动打开遥控」开着（YF-9）；缺省 = 关。 */
  autoStart?: boolean
  /**
   * 这次打开星芒时自动打开遥控没成功的原因（YR-7），跟在设置里点开打不开时那句一样；卡片上自动打开那一行下面说。
   * 连上了、关掉了自动打开就不带；缺省 = 没有这回事。
   */
  autoStartFailure?: string
  /** 「多久没消息就自动关」选的小时数（YF-10）；缺省 = 不自动关。 */
  idleCloseHours?: RemoteIdleCloseHours
  /**
   * 手机上最近一条因为电脑上的 Codex 起不来没做（YK-5），卡片上摆一条黄条。
   * 下次 Codex 起来了、或者遥控全关了就不带；缺省 = 没有这回事。
   */
  codexStartFailed?: boolean
  /** 手机上最近一条（YF-13）；这次打开遥控以后还没发来过、或者遥控全关了就不带。 */
  lastRequest?: CodexRemoteLastRequestSnapshot
  /** 「手机端使用的模型」单独选的型号；缺省 = 跟电脑上的 Codex 一样。 */
  model?: string
  /** 「权限」选了「只读」才带；缺省 = 「默认」。 */
  permission?: 'readOnly'
  /** 上次选过，但没有当前授权。不得预选新对话。 */
  conversationNeedsSelection?: true
  /** 仅在本次运行中区分不再有效的选择列表，不包含账号标识。 */
  conversationRevision?: number
  /** 这次明确选过的对话。 */
  conversation?: CodexRemoteConversationItem
  channels: Record<RemoteChannelId, CodexRemoteChannelSnapshot>
}

/**
 * 本机 Codex 的一段对话（「选择对话」列表里的一项）。folder 的主目录已换成 ~；updatedAt 是毫秒。
 * id 只是 Codex 的对话编号，选哪段由主进程按上一次列出来的那份认，渲染层给不了文件夹路径（I5）。
 */
export interface CodexRemoteConversationItem {
  id: string
  title: string
  folder: string
  updatedAt: number
}

/**
 * 「选择对话」读出来的列表。supported = false：本机的 Codex 早于 0.169，或者这次接对话时核出它套不上遥控的规矩，
 * 接不了已有对话，只能选新对话。
 * 读不出来时通道直接报错，不在这里。
 */
export type CodexRemoteConversationList =
  | { supported: true; items: CodexRemoteConversationItem[] }
  | { supported: false }

/**
 * 电脑页「选择对话」碰到的几种情况，主进程拒绝时原样上屏，页面上那几处也用同一句（yoyo 2026-11-22 北京 13:15
 * 「接对话字改」，原文第 5、13、15、16 句）。
 */
export const remoteConversationErrors = {
  busy: 'Codex 正在处理消息，请待其完成后再切换对话。',
  unreadable: '无法读取对话列表，请稍后重试。',
  folderNotAllowed: '该对话所在的文件夹不允许用于遥控，请选择其他对话。',
  unsupported: '当前 Codex 版本暂不支持继续已有对话，请选择新对话。',
} as const

/** 对话列表、电脑页那行小字、手机上「对话」回复里的时间：本机时间的「11-21 18:30」。 */
export function remoteConversationTime(ms: number): string {
  const date = new Date(ms)
  return `${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

/** Codex 的对话编号（UUID，Codex 0.169 起是 UUIDv7）。 */
export function isCodexThreadId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}
