/**
 * 主进程和电脑操控助手之间说的话：标准输入输出，一行一条 JSON（docs/1.0/06 第 3.3 节）。
 * 没有端口、没有文件。两头各自都要核一遍，做法见 docs/1.0/20-desktop-control.md。
 */

export const agentProtocolVersion = 1

export const agentLineLimits = {
  /** 发过去的最长的一条是填字，2000 个字转义以后也到不了。 */
  requestBytes: 64 * 1024,
  /** 收回来的，带一张图。 */
  responseBytes: 8 * 1024 * 1024,
} as const

/** 没有图的消息另有一条小得多的线：读一个窗口的控件用不了这么多。 */
export const agentPayloadLimits = {
  windows: 200,
  nodes: 800,
  depth: 40,
  nameLength: 200,
  /** 一行里每一格写着的字，连在一起。客户点头之前要看得全。 */
  rowLength: 1_000,
  dialogLength: 1_000,
  dialogLines: 400,
  titleLength: 300,
  pathLength: 1_024,
  imageBase64: 4 * 1024 * 1024,
  imageEdge: 1_600,
} as const

export type AgentOperation =
  | 'hello'
  | 'list_windows'
  | 'check_window'
  | 'begin'
  | 'observe'
  | 'inspect_tree'
  | 'capture_region'
  | 'click'
  | 'type_text'
  | 'hotkey'
  | 'scroll'
  | 'abort'

/** 每样最多等多久。过了就当助手坏了，直接结束它，不等第二次。 */
export const agentTimeoutMs: Readonly<Record<AgentOperation, number>> = {
  hello: 5_000,
  list_windows: 5_000,
  check_window: 5_000,
  begin: 5_000,
  observe: 3_000,
  inspect_tree: 8_000,
  capture_region: 5_000,
  click: 5_000,
  type_text: 10_000,
  hotkey: 5_000,
  scroll: 5_000,
  // 06 第 3.4 节：100 毫秒内没停就强行结束，整个 300 毫秒以内。
  abort: 100,
}

/** 开始以后助手每秒报一次。停了说明整个卡住了。 */
export const agentBeatMs = 1_000
export const agentSilenceMs = 4_000

/** 要动的那个窗口。进程号会被系统收回再用，加上启动时刻才认得准是同一个。 */
export interface AgentTarget {
  readonly windowId: string
  readonly processId: number
  readonly processStartedAt: string
  /** `buildProgramIdentity` 规整过的路径，Mac 上是 Bundle ID。 */
  readonly program: string
  readonly signer: string | null
  readonly digest: string | null
}

export interface AgentRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** 点哪里：上一次读到的控件，或者上一张图里的位置。`snapshotId` 不是最近那一次的，助手不动。 */
export type AgentPlace =
  | { readonly snapshotId: string, readonly ref: string }
  | { readonly snapshotId: string, readonly x: number, readonly y: number }

/** 主进程判断时看到的那个控件。动手前助手再读一次，名字、种类有一样变了就不动。 */
export interface AgentExpectation {
  readonly role: AgentControlRole
  readonly name: string
}

/** 客户点过头的是哪一种。只有主进程写，AI 给的参数里没有这一项。 */
export type AgentConfirmation = 'submit' | 'delete' | 'unrecognized'

export type AgentScrollDirection = 'up' | 'down' | 'left' | 'right'

export type AgentCommand =
  | { readonly op: 'hello', readonly params: { readonly protocol: typeof agentProtocolVersion, readonly hostProcessId: number } }
  | { readonly op: 'list_windows', readonly params: Record<string, never> }
  /** 问客户之前先看这个软件做不做得了。这时客户还没答应，只许回有没有网页，别的一个字都不读出来。 */
  | { readonly op: 'check_window', readonly target: AgentTarget, readonly params: Record<string, never> }
  | { readonly op: 'begin', readonly target: AgentTarget, readonly params: { readonly pauseOnInput: boolean } }
  | { readonly op: 'observe', readonly target: AgentTarget, readonly params: { readonly at: AgentPlace | null } }
  | { readonly op: 'inspect_tree', readonly target: AgentTarget, readonly params: { readonly maxNodes: number, readonly maxDepth: number } }
  | { readonly op: 'capture_region', readonly target: AgentTarget, readonly params: { readonly maxEdge: number } }
  | {
    readonly op: 'click'
    readonly target: AgentTarget
    readonly params: {
      readonly at: AgentPlace
      readonly count: 1 | 2
      readonly expect: AgentExpectation | null
      /** 外面那个按钮（见 `AgentObservation.around`）也要还是核的时候那一个。没有给 null，那现在也得没有。 */
      readonly around: AgentExpectation | null
      readonly confirmed: AgentConfirmation | null
    }
  }
  | {
    /**
     * `text` 里只会有文字和换行。带换行的只会写给 `document`，助手要用系统的写入接口一次写进去；写不进去回
     * `line_break`，一个字都不写。换行绝不能变成敲回车：聊天框里那就是发出去了。
     */
    readonly op: 'type_text'
    readonly target: AgentTarget
    readonly params: {
      readonly at: AgentPlace
      readonly text: string
      readonly replace: boolean
      readonly expect: AgentExpectation
      readonly confirmed: AgentConfirmation | null
    }
  }
  | {
    readonly op: 'hotkey'
    readonly target: AgentTarget
    readonly params: { readonly keys: string, readonly expect: AgentExpectation | null, readonly confirmed: AgentConfirmation | null }
  }
  | {
    readonly op: 'scroll'
    readonly target: AgentTarget
    readonly params: { readonly at: AgentPlace | null, readonly direction: AgentScrollDirection, readonly amount: number }
  }
  | { readonly op: 'abort', readonly params: Record<string, never> }

export type AgentRequest = AgentCommand & { readonly seq: number, readonly id: string, readonly timeoutMs: number }

/**
 * 助手不肯做、做不成的原因。`blocked-*` 是撞上了禁止的东西，要停下来告诉客户；
 * 别的大多是画面变了，AI 重新看一眼再来。
 */
export const agentFailureCodes = [
  'bad_request',
  'busy',
  'aborted',
  /** 目标没了，或者进程、路径、签名跟开始时不是同一个。 */
  'target_gone',
  'target_changed',
  'target_not_foreground',
  /** 要点的位置上面盖着别的窗口（操作条也算），或者点下去、滚下去会先到别的东西身上。 */
  'target_covered',
  'outside_window',
  'snapshot_stale',
  'control_gone',
  'control_changed',
  'control_disabled',
  /** 这个动作要客户点头，请求里没带。 */
  'needs_confirmation',
  /** 要填的字里有换行，这个框不能直接写进去。 */
  'line_break',
  'blocked_app',
  'blocked_title',
  /** 点下去是付款。客户点过头也不替他点。 */
  'blocked_payment',
  'blocked_password',
  'blocked_session',
  'blocked_elevated',
  'blocked_key',
  /** 弹出了选文件的窗口，让客户自己选。 */
  'file_dialog',
  'customer_input',
  /** 从开始或者客户上一次点“继续”算起，30 分钟或 200 步了。助手自己数的，跟主进程数的那份分开。 */
  'limit_reached',
  'permission_missing',
  'capture_failed',
  'input_rejected',
  'internal',
] as const

export type AgentFailureCode = (typeof agentFailureCodes)[number]

/**
 * 控件的种类就这几样，助手把系统里的几十种归进来，归不进来的写 `custom`。
 * `document` 只给能写好几行字的正文，拿不准能不能换行的归 `edit`；只读的、画出来的一整块是 `container`，那里面到底有什么读不出来。
 */
export const agentControlRoles = [
  'button', 'split-button', 'menu-item', 'link', 'check-box', 'radio-button', 'combo-box', 'edit', 'password', 'document', 'list-item', 'data-item', 'cell', 'tab',
  'tree-item', 'header', 'spinner', 'slider', 'scroll-bar', 'text', 'image', 'container', 'custom',
] as const

export type AgentControlRole = (typeof agentControlRoles)[number]

export type AgentSession = 'unlocked' | 'locked' | 'secure-desktop' | 'unknown'

/** 一个窗口是谁的。名字类的字段来自程序文件本身，谁都能乱写，只用来多拦，不用来放行。 */
export interface AgentWindow {
  readonly windowId: string
  readonly processId: number
  readonly processStartedAt: string
  readonly executablePath: string
  readonly bundleId: string | null
  readonly signer: string | null
  /**
   * 签名验过没有：用系统自己的办法验，有效、可信、文件没改过，才写 true。没签名、验不过、过期说不清、
   * 要上网才能查的，一律 false。`signer` 只是证书上写的名字，不能拿来认人。
   */
  readonly signatureTrusted: boolean
  /** 程序文件的 SHA-256，64 位小写十六进制。`signatureTrusted` 是 false 时必须给，算不出来给 null，那就不许操作。 */
  readonly digest: string | null
  readonly originalName: string | null
  readonly productName: string | null
  readonly description: string | null
  readonly companyName: string | null
  readonly windowClass: string
  readonly title: string
  readonly bounds: AgentRect
  /** 读不出来给 null，当成有管理员权限处理。弹出来的小窗口也各自报自己的。 */
  readonly elevated: boolean | null
}

export interface AgentControl {
  readonly ref: string
  readonly depth: number
  readonly role: AgentControlRole
  readonly name: string
  /** 密码框永远不给。 */
  readonly value: string | null
  readonly enabled: boolean
  readonly focused: boolean
  readonly bounds: AgentRect | null
}

/** `windowId` 是它最终属于的那个主窗口：主窗口弹出来的小窗口也写主窗口的编号。`processId` 是这个窗口自己的。 */
export interface AgentWindowOwner {
  readonly windowId: string
  readonly processId: number
}

/**
 * 弹窗里的一行字写在哪里。拿来判的只有弹窗自己说的话，所以要分清，见 dialog-words.ts。
 *
 * `title` 标题；`said` 写着的一段字、一个链接；`field` 输入框前面那几个字、输入框自己的名字；`pick` 下拉框前面的，选的是什么没有读；`shown` 框框、认不出的控件上写着的；`choice` 勾选框、单选上写着的；
 * `data` 列表、表格的一行里的，输入框里填着的。拿不准的写 `said`。
 */
export const dialogLineSources = ['title', 'said', 'field', 'pick', 'shown', 'choice', 'data'] as const

export interface DialogLine {
  readonly from: (typeof dialogLineSources)[number]
  readonly text: string
}

/** 动手之前的那一眼。主进程据此判断，助手动手前自己还会再看一次。 */
export interface AgentObservation {
  readonly kind: 'observation'
  readonly window: AgentWindow
  /** 主窗口弹出来、正挡在前面的那个小窗口。AI 真正在动的是它，所以也要照样核一遍。 */
  readonly popup: AgentWindow | null
  readonly foreground: AgentWindowOwner | null
  /** 问了位置时，那个位置最上面是谁。 */
  readonly owner: AgentWindowOwner | null
  readonly session: AgentSession
  /** 窗口里有没有看得见的密码框，连弹出来的小窗口一起找。有一处读不出来就给 null，当成有。 */
  readonly passwordVisible: boolean | null
  readonly fileDialog: boolean
  readonly minimized: boolean
  /** 窗口里、弹出来的小窗口里有网页时的地址，嵌在普通软件里的也算；有网页、读不出地址的给空字符串。第一版只要有就不操作。 */
  readonly webAddress: string | null
  /** 要点的是主窗口自己（点在空白处）时，名字给空的：那是窗口标题，不是按钮名字。`focused` 也一样。 */
  readonly control: AgentControl | null
  /**
   * 要点的是按钮上的字、图时，点下去办的是外面那个按钮的事，报在这里。有好几层就报最重的，没有给 null。没名字的按钮外面还有按钮的，报有名字的那个。
   * 软件自己画的一块、比要点的大不了多少的框框也算按钮；要点的是输入框、一行、一格的，只算真的按钮。
   */
  readonly around: AgentControl | null
  /** 从要点的那个往外找到 `around`，中间隔着没有名字的按钮：点的是那个没名字的，`around` 只是装着它。 */
  readonly unnamedBetween: boolean
  /** 往外找按钮，找到一半对方软件不回话：外面还有没有按钮、是什么按钮都不知道。`around` 是在那以前看到的。 */
  readonly aroundUnread: boolean
  /** 要点的在表格、列表的一行里时，那一行每一格写着什么，一格一行，太长的截短，给客户看。不在一行里给 null；读不全的给空字符串。 */
  readonly row: string | null
  /** 没有截短的整行的摘要，每一格的名字和内容都算进去。客户点头以后，照它核还是不是刚才那一行。`row` 是 null 或者空的，这里给 null。 */
  readonly rowDigest: string | null
  readonly focused: AgentControl | null
  /** 跟要点的控件同一个弹窗里写着的字，用来分清“确定”是确定什么。不带按钮自己的名字，一段字当按钮用、只写着“取消”的也不带。没有弹窗给 null。 */
  readonly dialog: readonly DialogLine[] | null
  /**
   * 要点的那个就在弹窗里：不是弹窗后面主窗口上的，不在弹窗里哪张单子的一行里、哪张有名字的卡片上；主窗口自己是系统对话框的也不算。说不准的给 false。
   * “取消”“关闭”要靠它分：弹窗上的是不办了，单子上、卡片上的是取消那张单子。
   */
  readonly controlInDialog: boolean
  /** 光标停着的那个也一样。 */
  readonly focusedInDialog: boolean
  /** 要点的是窗口标题栏上系统自己的那个关闭按钮。报上来的名字也是“×”，单子、卡片上自己画的“×”不算。 */
  readonly controlInTitleBar: boolean
  /** 弹窗里的字没读全：控件太多、有一块对方软件不回话、有个框问不出写着什么、字太多，或者除了标题一句都没读到。`dialog` 是读到了的那些。 */
  readonly dialogUnread: boolean
}

export type AgentPayload =
  | {
    readonly kind: 'hello'
    readonly protocol: number
    readonly version: string
    readonly elevated: boolean
    /** Mac 才有。 */
    readonly permissions: { readonly accessibility: boolean, readonly screenRecording: boolean } | null
  }
  | { readonly kind: 'windows', readonly windows: readonly AgentWindow[] }
  /** 里面有没有网页，跟 `webAddress` 认的是同一样东西。看不清给 null，当成有。 */
  | { readonly kind: 'window-check', readonly webPage: boolean | null }
  | AgentObservation
  | { readonly kind: 'tree', readonly snapshotId: string, readonly nodes: readonly AgentControl[], readonly truncated: boolean }
  | {
    readonly kind: 'image'
    readonly snapshotId: string
    readonly mimeType: 'image/png' | 'image/jpeg'
    readonly width: number
    readonly height: number
    readonly data: string
  }
  | { readonly kind: 'ack' }

export type AgentPayloadKind = AgentPayload['kind']

/** 每样请求只该回这一种，回了别的当助手坏了。 */
export const agentPayloadKinds = {
  hello: 'hello',
  list_windows: 'windows',
  check_window: 'window-check',
  begin: 'ack',
  observe: 'observation',
  inspect_tree: 'tree',
  capture_region: 'image',
  click: 'ack',
  type_text: 'ack',
  hotkey: 'ack',
  scroll: 'ack',
  abort: 'ack',
} as const satisfies Readonly<Record<AgentOperation, AgentPayloadKind>>

export type AgentPayloadOf<TOperation extends AgentOperation> = Extract<AgentPayload, { readonly kind: (typeof agentPayloadKinds)[TOperation] }>

export type AgentMessage =
  | { readonly type: 'done', readonly seq: number, readonly id: string, readonly payload: AgentPayload }
  | { readonly type: 'failed', readonly seq: number, readonly id: string, readonly code: AgentFailureCode }
  | { readonly type: 'beat' }
  /**
   * 客户自己动了鼠标键盘。助手已经先停了手上那一步，这一条只是告诉主进程；还在动就每 0.2 秒再报一次，
   * 主进程靠它知道手停下来没有。`escape` 是按了 Esc。
   */
  | { readonly type: 'customer_input', readonly escape: boolean }

const idPattern = /^[A-Za-z0-9-]{1,64}$/

export function buildAgentRequest(command: AgentCommand, seq: number, id: string): AgentRequest {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('电脑操控请求的序号不对')
  if (!idPattern.test(id)) throw new Error('电脑操控请求的编号不对')
  return { ...command, seq, id, timeoutMs: agentTimeoutMs[command.op] }
}

export function encodeAgentRequest(request: AgentRequest): string {
  // JSON.stringify 会把字符串里的换行写成 \n，一条请求不会断成两行。
  const line = `${JSON.stringify(request)}\n`
  if (Buffer.byteLength(line, 'utf8') > agentLineLimits.requestBytes) throw new Error('电脑操控请求太长')
  return line
}
