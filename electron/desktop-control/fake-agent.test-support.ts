import { createRequire } from 'node:module'
import path from 'node:path'
import type { AgentChild } from './agent-process'
import type { AgentControl, AgentFailureCode, AgentObservation, AgentPayloadOf, AgentRequest, AgentWindow } from './protocol'

/** 假助手本身是一个讲同样协议的 node 小程序，这里只是给它写上类型。 */

export interface FakeWorld {
  hello: Omit<AgentPayloadOf<'hello'>, 'kind'>
  windows: readonly AgentWindow[]
  controls: readonly AgentControl[]
  webPage: boolean | null
  seen: Partial<AgentObservation>
  readonly requests: AgentRequest[]
  readonly actions: AgentRequest[]
  before: ((request: AgentRequest) => AgentFailureCode | void | Promise<AgentFailureCode | void>) | null
  slowAbort: Promise<void> | null
  ignore: (request: AgentRequest) => boolean
}

export interface FakeAgentChild extends AgentChild {
  readonly agent: { customerInput(escape?: boolean): void, raw(text: string): void }
  hasExited(): boolean
  die(): void
}

interface FakeAgentProgram {
  createFakeWorld(change?: Partial<FakeWorld>): FakeWorld
  createFakeAgentChild(world: FakeWorld, options?: { readonly beatMs?: number }): FakeAgentChild
}

export const fakeAgentProgramPath = path.join(__dirname, 'fake-agent.test-support.cjs')

const program = createRequire(__filename)('./fake-agent.test-support.cjs') as FakeAgentProgram

export const { createFakeWorld, createFakeAgentChild } = program
