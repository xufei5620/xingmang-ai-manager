import type { Readable, Writable } from 'node:stream'
import {
  agentBeatMs,
  agentProtocolVersion,
  agentSilenceMs,
  buildAgentRequest,
  encodeAgentRequest,
  type AgentCommand,
  type AgentFailureCode,
  type AgentOperation,
  type AgentPayload,
  type AgentPayloadOf,
} from './protocol'
import { createAgentLineReader, parseAgentMessage } from './protocol-parse'

/**
 * 主进程这一半：起助手、看着它、随时能结束它。
 *
 * 助手有一点不对就整个结束，不重试、不猜：它手里是客户的鼠标和键盘。结束以后要接着用，起一个新的。
 */

/** `child_process.spawn` 回来的东西里用得着的那几样。 */
export interface AgentChild {
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  kill(signal: 'SIGKILL'): boolean
  on(event: 'exit', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

/** 起助手时说好它能做什么。`look` 的那种手里没有鼠标键盘，叫它点它也点不了。 */
export type AgentMode = 'look' | 'operate'

export type AgentLoss =
  /** 起不来、自己退了、管道断了。 */
  | 'exited'
  /** 没有心跳，或者一条话过了时限没回。 */
  | 'stalled'
  /** 回来的话对不上规矩。 */
  | 'malformed'

/** `agent_gone`：助手没了，这一次操作做不下去。别的都是助手自己说的。 */
export class AgentError extends Error {
  constructor(readonly code: AgentFailureCode | 'agent_gone', detail: string = code) {
    super(detail)
    this.name = 'AgentError'
  }
}

export interface AgentProcessOptions {
  launch(): AgentChild
  readonly hostProcessId: number
  /** 客户自己动了鼠标键盘。助手已经先停了手。 */
  onCustomerInput(escape: boolean): void
  /** 不是我们叫它停的，它就没了。只叫一次。 */
  onGone(loss: AgentLoss): void
  readonly timing?: { readonly beatMs?: number, readonly silenceMs?: number, readonly requestMs?: number, readonly abortMs?: number }
}

export interface AgentProcess {
  readonly hello: AgentPayloadOf<'hello'>
  /** 一次只有一条在路上，上一条没回来就再叫会当场拒绝。 */
  request<TCommand extends Exclude<AgentCommand, { readonly op: 'hello' | 'abort' }>>(command: TCommand): Promise<AgentPayloadOf<TCommand['op']>>
  /** 停下手上那一步，助手还留着。在路上的那条马上以 `aborted` 结束；0.1 秒没停下来就强行结束它。 */
  abort(): Promise<void>
  /** 停手并结束助手。叫了以后一个动作也不会再发出去。 */
  close(): Promise<void>
}

interface PendingRequest {
  readonly seq: number
  readonly id: string
  readonly op: AgentOperation
  readonly timer: ReturnType<typeof setTimeout>
  resolve(payload: AgentPayload): void
  reject(error: AgentError): void
}

export async function startAgentProcess(options: AgentProcessOptions): Promise<AgentProcess> {
  const { beatMs = agentBeatMs, silenceMs = agentSilenceMs, requestMs, abortMs } = options.timing ?? {}
  let child: AgentChild
  try {
    child = options.launch()
  } catch (error) {
    throw new AgentError('agent_gone', error instanceof Error ? error.message : String(error))
  }
  let ended = false
  /** 握手做完才算交出去，之前没了直接让 start 失败，不另外报一次。 */
  let started = false
  /** 我们自己叫它停的，怎么停的都不算它没了。 */
  let closing = false
  let seq = 0
  let current: PendingRequest | null = null
  let aborting: PendingRequest | null = null
  /** 叫停时还在路上的那一条。它晚一步回来是正常的，认得出就不当坏消息。 */
  let abandoned: PendingRequest | null = null
  let missed = 0
  // 数次数不看钟点：电脑睡一觉醒来，不会一睁眼就把它当卡死。
  const beatTimer = setInterval(() => {
    missed += 1
    if (missed * beatMs >= silenceMs) end('stalled')
  }, beatMs)

  function end(loss: AgentLoss | null): void {
    if (ended) return
    ended = true
    clearInterval(beatTimer)
    const waiting = [current, aborting]
    current = aborting = abandoned = null
    // 直接结束，不等它自己收尾。它把按下和松开一次交给系统；正好结束在中间会不会有键一直按着，还没在真机上证实。
    child.kill('SIGKILL')
    child.stdin?.destroy()
    child.stdout?.destroy()
    for (const request of waiting) {
      if (!request) continue
      clearTimeout(request.timer)
      if (request.op === 'abort') request.resolve({ kind: 'ack' })
      else request.reject(new AgentError(loss ? 'agent_gone' : 'aborted'))
    }
    if (loss && started && !closing) options.onGone(loss)
  }

  /**
   * 到点了还没有回答。可能是主进程自己忙住了，回答早就到了、只是还没读：到点的钟总比读管道先轮到，
   * 所以让一轮，先把到了的收完，真没回的才算卡死。
   */
  function giveUpUnlessAnswered(asked: number): void {
    setImmediate(() => { if (current?.seq === asked || aborting?.seq === asked) end('stalled') })
  }

  /** `register` 先记下是哪一条在等，再写出去：回答可能当场就到。 */
  function send(command: AgentCommand, register: (pending: PendingRequest) => void, resolve: PendingRequest['resolve'], reject: PendingRequest['reject']): void {
    const id = `cu-${seq += 1}`
    const request = buildAgentRequest(command, seq, id)
    const line = encodeAgentRequest(request)
    const limit = command.op === 'abort' ? abortMs : requestMs
    register({ seq, id, op: command.op, resolve, reject, timer: setTimeout(giveUpUnlessAnswered, limit ?? request.timeoutMs, request.seq) })
    child.stdin?.write(line)
  }

  function sendRequest(command: AgentCommand): Promise<AgentPayload> {
    if (ended) return Promise.reject(new AgentError('agent_gone'))
    if (current || aborting) return Promise.reject(new AgentError('busy'))
    return new Promise((resolve, reject) => { send(command, (pending) => { current = pending }, resolve, reject) })
  }

  function abort(): Promise<void> {
    if (ended) return Promise.resolve()
    const interrupted = current
    if (interrupted) {
      clearTimeout(interrupted.timer)
      abandoned = interrupted
      current = null
      interrupted.reject(new AgentError('aborted'))
    }
    return new Promise((resolve) => {
      if (aborting) {
        const { resolve: first } = aborting
        aborting = { ...aborting, resolve: (payload) => { first(payload); resolve() } }
      } else {
        send({ op: 'abort', params: {} }, (pending) => { aborting = pending }, () => resolve(), () => resolve())
      }
    })
  }

  function receive(line: string): void {
    if (ended) return
    const waiting = [current, aborting, abandoned]
    const message = parseAgentMessage(line, (answered, id) => waiting.find((request) => request?.seq === answered && request.id === id)?.op ?? null)
    if (!message) {
      end('malformed')
      return
    }
    missed = 0
    if (message.type === 'beat') return
    if (message.type === 'customer_input') {
      options.onCustomerInput(message.escape)
      return
    }
    if (message.seq === abandoned?.seq) {
      abandoned = null
      return
    }
    if (message.seq === aborting?.seq) {
      if (message.type === 'failed') {
        end('stalled')
        return
      }
      const { resolve, timer } = aborting
      clearTimeout(timer)
      aborting = abandoned = null
      resolve(message.payload)
      return
    }
    const request = current
    if (!request) return
    clearTimeout(request.timer)
    current = null
    if (message.type === 'done') request.resolve(message.payload)
    else request.reject(new AgentError(message.code))
  }

  const reader = createAgentLineReader({ onLine: receive, onOverflow: () => end('malformed') })
  child.on('exit', () => end('exited'))
  child.on('error', () => end('exited'))
  // 管道断了会从这里冒出来，不接住就是主进程的未捕获异常。
  child.stdin?.on('error', () => end('exited'))
  child.stdout?.on('error', () => end('exited'))
  child.stdout?.on('data', (chunk: Buffer) => { if (!ended) reader.push(chunk) })
  child.stdout?.on('end', () => end('exited'))
  if (!child.stdin || !child.stdout) end('exited')

  const hello = await sendRequest({ op: 'hello', params: { protocol: agentProtocolVersion, hostProcessId: options.hostProcessId } })
  if (hello.kind !== 'hello' || hello.protocol !== agentProtocolVersion) {
    end(null)
    throw new AgentError('agent_gone', '助手的版本对不上')
  }
  started = true

  return {
    hello,
    request<TCommand extends Exclude<AgentCommand, { readonly op: 'hello' | 'abort' }>>(command: TCommand) {
      // parseAgentMessage 已经按这一条的 op 核过回来的种类。
      return sendRequest(command) as Promise<AgentPayloadOf<TCommand['op']>>
    },
    abort,
    async close() {
      closing = true
      await abort()
      end(null)
    },
  }
}
