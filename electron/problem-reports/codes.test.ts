import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { installReasonCodes, installStepCodes, installTargetCodes, type InstallFailureReason, type InstallFailureStep } from '../install-failure-codes'
import { buildProblemCode, problemPlans, problemReasonCodes } from './codes'
import type { ProblemIdentity } from './types'

describe('problem codes', () => {
  it('uses X-28 installation tokens for failed downloads', () => {
    const failure = { kind: 'install', target: 'codex', step: 'download', reason: 'interrupted' } as const
    const expected = ['P01', installTargetCodes.codex, installStepCodes.download, installReasonCodes.interrupted].join('-')
    expect(buildProblemCode(failure)).toBe(expected)
    expect(buildProblemCode({ ...failure, target: 'deepseek' })).toBe('P01-ds-dl-cut')
  })

  it('keeps short, unique problem ids and bounded, deduplicated checks', () => {
    const plans = Object.values(problemPlans)
    expect(Object.fromEntries(Object.entries(problemPlans).map(([kind, plan]) => [kind, plan.code]))).toEqual({
      install: 'P01', toolUpdate: 'P02', launch: 'P03', configure: 'P04', login: 'P05',
      switchRoute: 'P06', send: 'P07', image: 'P08', video: 'P09', store: 'P10',
      appUpdate: 'P11', exit: 'P12', language: 'P13', save: 'P14', afterUpdate: 'P15',
      payment: 'P16', hang: 'P17',
    })
    for (const code of Object.values(installTargetCodes)) expect(code).toMatch(/^[a-z]{2,3}$/)
    for (const code of Object.values(installStepCodes)) expect(code).toMatch(/^[a-z]{2}$/)
    for (const { checks, timeoutMs } of plans) {
      expect(new Set<string>(checks).size).toBe(checks.length)
      expect(checks.length).toBeGreaterThan(0)
      expect(checks.length).toBeLessThanOrEqual(4)
      expect(timeoutMs).toBe(checks.some((check) => check === 'disk') ? 1500 : 250)
      for (const check of checks) expect(check).toMatch(/^[a-z]{1,8}$/)
    }
    const reasons = Object.values(problemReasonCodes)
    expect(new Set(reasons).size).toBe(reasons.length)
    expect(reasons).not.toContain(installReasonCodes.cancelled)
    for (const code of reasons) expect(code).toMatch(/^[a-z]{2,5}$/)
  })

  it('encodes every installation step and reason without counting cancellation', () => {
    for (const kind of ['install', 'toolUpdate'] as const) {
      for (const step of Object.keys(installStepCodes) as InstallFailureStep[]) {
        for (const reason of Object.keys(installReasonCodes) as InstallFailureReason[]) {
          const code = buildProblemCode({ kind, target: 'antigravityDesktop', step, reason })
          expect(code).toBe(reason === 'cancelled' ? null
            : [problemPlans[kind].code, 'agd', installStepCodes[step], installReasonCodes[reason]].join('-'))
        }
      }
    }
  })

  it('distinguishes the same cause in different operations and represents inconclusive checks explicitly', () => {
    expect(buildProblemCode({ kind: 'login', target: 'app', reason: 'timeout' })).toBe('P05-app-time')
    expect(buildProblemCode({ kind: 'send', target: 'claude', reason: 'timeout' })).toBe('P07-cc-time')
    expect(buildProblemCode({ kind: 'afterUpdate', target: 'app', reason: 'unknown' })).toBe('P15-app-unk')
  })

  it('rejects retired tools, non-install reasons on installs and keys outside the tables', () => {
    const install = { kind: 'install', target: 'codex', step: 'download', reason: 'timeout' } as const
    for (const patch of [
      { target: 'opencode' }, { target: 'app' }, { target: 'toString' }, { reason: 'authentication' },
      { step: 'constructor' }, { kind: '__proto__' }, { reason: ['timeout'] }, { reason: 'unknown\n' },
    ]) {
      // Stored data can be malformed even when the producer was type-checked.
      expect(buildProblemCode({ ...install, ...patch } as ProblemIdentity)).toBeNull()
    }
  })

  it('does not copy raw text or coerce unknown fields into a code', () => {
    const failure = { kind: 'launch', target: 'codexDesktop', reason: 'missing' } as const
    fc.assert(fc.property(fc.string({ unit: 'binary' }), (text) => {
      const input = { ...failure, error: text, path: text, account: text }
      expect(buildProblemCode(input)).toBe('P03-cdx-miss')
      for (const field of ['kind', 'target', 'reason']) {
        expect(buildProblemCode({ ...input, [field]: '/' + text })).toBeNull()
      }
    }))
  })
})
