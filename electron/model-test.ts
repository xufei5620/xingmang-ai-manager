import { createHash, randomBytes } from 'node:crypto'
import { isRecord } from './input-guards'

// This opaque id goes to the UI with a successful catalogue check. The credential
// and even its fingerprint stay in main. Each tool has just one live offer.
export interface ModelTestConsent {
  acknowledgeBilling: true
  testId: string
}

export function parseModelTestConsent(target: string, input: unknown): ModelTestConsent {
  if ((target !== 'claude' && target !== 'claudeDesktop') || !isRecord(input)
    || Object.keys(input).length !== 2 || input.acknowledgeBilling !== true
    || typeof input.testId !== 'string' || !/^[a-f0-9]{32}$/.test(input.testId)) {
    throw new Error('请先核对模型清单，再确认本次实测可能产生费用。')
  }
  return { acknowledgeBilling: true, testId: input.testId }
}

export function probeTarget(...values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

export function createModelTestGuard() {
  let pending: { id: string; target: string } | undefined
  let busy = false
  return {
    offer(target: string) {
      if (busy) return undefined
      const id = randomBytes(16).toString('hex')
      pending = { id, target }
      return id
    },
    async run<T>(approval: ModelTestConsent, target: string, work: () => Promise<T>): Promise<T> {
      if (busy || approval.acknowledgeBilling !== true || !pending || pending.id !== approval.testId || pending.target !== target) {
        throw new Error('账号或检测目标已变化，请重新测试连接并确认。')
      }
      pending = undefined
      busy = true
      try { return await work() } finally { busy = false }
    },
  }
}
