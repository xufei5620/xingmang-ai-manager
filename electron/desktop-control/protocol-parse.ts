import { isRecord } from '../input-guards'
import { joinDialogText } from './dialog-words'
import {
  agentControlRoles,
  agentFailureCodes,
  agentLineLimits,
  agentPayloadKinds,
  agentPayloadLimits,
  dialogLineSources,
  type AgentControl,
  type AgentControlRole,
  type AgentFailureCode,
  type AgentMessage,
  type AgentObservation,
  type AgentOperation,
  type AgentPayload,
  type AgentPayloadKind,
  type AgentRect,
  type AgentSession,
  type AgentWindow,
  type AgentWindowOwner,
  type DialogLine,
} from './protocol'

/**
 * 助手回来的话照外来数据核对：它读的是别人软件里的内容，自己也可能出错或者被换掉。
 * 有一个字段不对就整条不认，主进程据此结束它，不猜它想说什么。
 */

class MalformedAgentMessage extends Error {}

function reject(what: string): never {
  throw new MalformedAgentMessage(what)
}

function text(value: unknown, maximum: number, what: string): string {
  if (typeof value !== 'string' || value.length > maximum || value.includes('\0')) reject(what)
  return value
}

function requiredText(value: unknown, maximum: number, what: string): string {
  const found = text(value, maximum, what)
  if (!found) reject(what)
  return found
}

function optionalText(value: unknown, maximum: number, what: string): string | null {
  return value === null ? null : text(value, maximum, what)
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') reject(what)
  return value
}

function integer(value: unknown, minimum: number, maximum: number, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) reject(what)
  return value
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) reject(what)
  return value
}

function matching(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) reject(what)
  return value
}

const windowIdPattern = /^[0-9]{1,20}$/
const startedAtPattern = /^[0-9]{1,24}$/
const refPattern = /^[a-z][0-9]{1,6}$/
const snapshotPattern = /^[A-Za-z0-9-]{1,40}$/
const digestPattern = /^[a-f0-9]{64}$/
const versionPattern = /^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$/
const idPattern = /^[A-Za-z0-9-]{1,64}$/
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/

/** 多个显示器时坐标可以是负的。 */
const coordinateLimit = 200_000

function rect(value: unknown): AgentRect {
  const found = record(value, '位置')
  return {
    x: integer(found.x, -coordinateLimit, coordinateLimit, '位置'),
    y: integer(found.y, -coordinateLimit, coordinateLimit, '位置'),
    width: integer(found.width, 0, coordinateLimit, '位置'),
    height: integer(found.height, 0, coordinateLimit, '位置'),
  }
}

function owner(value: unknown): AgentWindowOwner | null {
  if (value === null) return null
  const found = record(value, '窗口')
  return { windowId: matching(found.windowId, windowIdPattern, '窗口编号'), processId: integer(found.processId, 1, 0xffff_ffff, '进程号') }
}

function windowFacts(value: unknown): AgentWindow {
  const found = record(value, '窗口')
  const signatureTrusted = flag(found.signatureTrusted, '签名')
  const { nameLength, pathLength, titleLength } = agentPayloadLimits
  return {
    windowId: matching(found.windowId, windowIdPattern, '窗口编号'),
    processId: integer(found.processId, 1, 0xffff_ffff, '进程号'),
    processStartedAt: matching(found.processStartedAt, startedAtPattern, '启动时刻'),
    executablePath: requiredText(found.executablePath, pathLength, '程序位置'),
    bundleId: optionalText(found.bundleId, nameLength, 'Bundle ID'),
    signer: signatureTrusted ? requiredText(found.signer, titleLength, '签名') : optionalText(found.signer, titleLength, '签名'),
    signatureTrusted,
    digest: found.digest === null ? null : matching(found.digest, digestPattern, '校验值'),
    originalName: optionalText(found.originalName, nameLength, '程序名'),
    productName: optionalText(found.productName, nameLength, '程序名'),
    description: optionalText(found.description, nameLength, '程序名'),
    companyName: optionalText(found.companyName, nameLength, '公司名'),
    windowClass: text(found.windowClass, nameLength, '窗口种类'),
    title: text(found.title, titleLength, '窗口标题'),
    bounds: rect(found.bounds),
    elevated: found.elevated === null ? null : flag(found.elevated, '权限'),
  }
}

const controlRoles: ReadonlySet<string> = new Set<AgentControlRole>(agentControlRoles)

function isControlRole(value: unknown): value is AgentControlRole {
  return typeof value === 'string' && controlRoles.has(value)
}

function control(value: unknown): AgentControl {
  const found = record(value, '控件')
  const role = found.role
  if (!isControlRole(role)) reject('控件种类')
  const content = optionalText(found.value, agentPayloadLimits.nameLength, '控件内容')
  // 助手漏了遮也不往后传：密码框里的字到这里为止。
  if (role === 'password' && content) reject('密码框带了内容')
  return {
    ref: matching(found.ref, refPattern, '控件编号'),
    depth: integer(found.depth, 0, agentPayloadLimits.depth, '控件层数'),
    role,
    name: text(found.name, agentPayloadLimits.nameLength, '控件名字'),
    value: content,
    enabled: flag(found.enabled, '控件状态'),
    focused: flag(found.focused, '控件状态'),
    bounds: found.bounds === null ? null : rect(found.bounds),
  }
}

function list<T>(value: unknown, maximum: number, what: string, parse: (item: unknown) => T): readonly T[] {
  if (!Array.isArray(value) || value.length > maximum) reject(what)
  return value.map(parse)
}

const sessions: ReadonlySet<string> = new Set<AgentSession>(['unlocked', 'locked', 'secure-desktop', 'unknown'])

function isSession(value: unknown): value is AgentSession {
  return typeof value === 'string' && sessions.has(value)
}

function dialogLine(value: unknown): DialogLine {
  const found = record(value, '弹窗里的字')
  const from = dialogLineSources.find((source) => source === found.from) ?? reject('弹窗里的字写在哪')
  return { from, text: requiredText(found.text, agentPayloadLimits.dialogLength, '弹窗里的字') }
}

function dialog(value: unknown): readonly DialogLine[] | null {
  if (value === null) return null
  const lines = list(value, agentPayloadLimits.dialogLines, '弹窗里的字', dialogLine)
  if (joinDialogText(lines).length > agentPayloadLimits.dialogLength) reject('弹窗里的字')
  return lines
}

function observation(found: Record<string, unknown>): AgentObservation {
  if (!isSession(found.session)) reject('锁屏状态')
  const row = optionalText(found.row, agentPayloadLimits.rowLength, '那一行的字')
  const rowDigest = optionalText(found.rowDigest, 64, '那一行的摘要')
  if (Boolean(row) !== Boolean(rowDigest) || rowDigest === '') reject('那一行的摘要')
  return {
    kind: 'observation',
    window: windowFacts(found.window),
    popup: found.popup === null ? null : windowFacts(found.popup),
    foreground: owner(found.foreground),
    owner: owner(found.owner),
    session: found.session,
    passwordVisible: found.passwordVisible === null ? null : flag(found.passwordVisible, '密码框'),
    fileDialog: flag(found.fileDialog, '选文件的窗口'),
    minimized: flag(found.minimized, '窗口状态'),
    webAddress: optionalText(found.webAddress, 4_096, '网址'),
    control: found.control === null ? null : control(found.control),
    around: found.around === null ? null : control(found.around),
    unnamedBetween: flag(found.unnamedBetween, '外面的按钮'),
    aroundUnread: flag(found.aroundUnread, '外面的按钮'),
    row,
    rowDigest,
    focused: found.focused === null ? null : control(found.focused),
    dialog: dialog(found.dialog),
    dialogUnread: flag(found.dialogUnread, '弹窗里的字'),
    controlInDialog: flag(found.controlInDialog, '在不在弹窗里'),
    focusedInDialog: flag(found.focusedInDialog, '在不在弹窗里'),
    controlInTitleBar: flag(found.controlInTitleBar, '在不在标题栏上'),
  }
}

function image(found: Record<string, unknown>): AgentPayload {
  const data = requiredText(found.data, agentPayloadLimits.imageBase64, '图片')
  const mimeType = found.mimeType
  // 只认真的是这两种图的开头，别的东西装成图片到不了 AI 那边。
  const signature = mimeType === 'image/png' ? 'iVBORw0KGgo' : mimeType === 'image/jpeg' ? '/9j/' : reject('图片种类')
  if (!data.startsWith(signature) || data.length % 4 !== 0 || !base64Pattern.test(data)) reject('图片')
  return {
    kind: 'image',
    snapshotId: matching(found.snapshotId, snapshotPattern, '画面编号'),
    mimeType: mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
    width: integer(found.width, 1, agentPayloadLimits.imageEdge, '图片大小'),
    height: integer(found.height, 1, agentPayloadLimits.imageEdge, '图片大小'),
    data,
  }
}

function permissions(value: unknown): { readonly accessibility: boolean, readonly screenRecording: boolean } | null {
  if (value === null) return null
  const found = record(value, '系统权限')
  return { accessibility: flag(found.accessibility, '系统权限'), screenRecording: flag(found.screenRecording, '系统权限') }
}

function payload(kind: AgentPayloadKind, value: unknown): AgentPayload {
  const found = record(value, '内容')
  if (found.kind !== kind) reject('内容种类')
  switch (kind) {
    case 'ack':
      return { kind }
    case 'hello':
      return {
        kind,
        protocol: integer(found.protocol, 1, 1_000, '版本'),
        version: matching(found.version, versionPattern, '版本'),
        elevated: flag(found.elevated, '权限'),
        permissions: permissions(found.permissions),
      }
    case 'windows':
      return { kind, windows: list(found.windows, agentPayloadLimits.windows, '窗口', windowFacts) }
    case 'window-check':
      return { kind, webPage: found.webPage === null ? null : flag(found.webPage, '网页') }
    case 'observation':
      return observation(found)
    case 'tree':
      return {
        kind,
        snapshotId: matching(found.snapshotId, snapshotPattern, '画面编号'),
        nodes: list(found.nodes, agentPayloadLimits.nodes, '控件', control),
        truncated: flag(found.truncated, '控件'),
      }
    case 'image':
      return image(found)
  }
}

const failureCodes: ReadonlySet<string> = new Set<AgentFailureCode>(agentFailureCodes)

function isFailureCode(value: unknown): value is AgentFailureCode {
  return typeof value === 'string' && failureCodes.has(value)
}

/** `operationOf` 告诉它这个序号问的是什么；不是正在等的那一条给 null，也整条不认。 */
export function parseAgentMessage(line: string, operationOf: (seq: number, id: string) => AgentOperation | null): AgentMessage | null {
  try {
    const found = record(JSON.parse(line) as unknown, '消息')
    if (found.event === 'beat') return { type: 'beat' }
    if (found.event === 'customer_input') return { type: 'customer_input', escape: flag(found.escape, '按键') }
    const seq = integer(found.seq, 1, Number.MAX_SAFE_INTEGER, '序号')
    const id = matching(found.id, idPattern, '编号')
    const operation = operationOf(seq, id)
    if (!operation) reject('没有在等的回答')
    if (found.ok === true) return { type: 'done', seq, id, payload: payload(agentPayloadKinds[operation], found.payload) }
    if (found.ok !== false || !isFailureCode(found.code)) reject('结果')
    return { type: 'failed', seq, id, code: found.code }
  } catch (error) {
    if (error instanceof MalformedAgentMessage || error instanceof SyntaxError) return null
    throw error
  }
}

export interface AgentLineReader {
  push(chunk: Buffer): void
}

/**
 * 把管道里一截一截的字节拼回一行一行。按字节找换行，汉字断在两截中间也不会坏。
 * 一行超过上限就不再收：对面已经不正常了，接着攒只会把内存吃光。
 */
export function createAgentLineReader(
  handlers: { onLine(line: string): void, onOverflow(): void },
  maximumBytes: number = agentLineLimits.responseBytes,
): AgentLineReader {
  let held: Buffer[] = []
  let heldBytes = 0
  let over = false
  return {
    push(chunk) {
      let rest = chunk
      while (!over) {
        const end = rest.indexOf(0x0a)
        const part = end < 0 ? rest : rest.subarray(0, end)
        heldBytes += part.length
        if (heldBytes > maximumBytes) {
          over = true
          held = []
          handlers.onOverflow()
          return
        }
        if (end < 0) {
          // 复制一份：管道会把同一块内存拿去装下一截。
          if (part.length > 0) held.push(Buffer.from(part))
          return
        }
        const line = Buffer.concat([...held, part]).toString('utf8').trim()
        held = []
        heldBytes = 0
        rest = rest.subarray(end + 1)
        if (line) handlers.onLine(line)
      }
    },
  }
}
