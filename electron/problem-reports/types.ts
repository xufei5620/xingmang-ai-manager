import type { InstallFailureReason, InstallFailureStep, InstallFailureStepCode, installTargetCodes } from '../install-failure-codes'
import type { problemPlans, problemReasonCodes } from './codes'

export type ProblemKind = keyof typeof problemPlans
export type ProblemCheck = typeof problemPlans[ProblemKind]['checks'][number]
export type ProblemCheckResult = 'ok' | 'bad' | 'na' | 'time'
export type ProblemChange = 'version' | 'location' | 'language' | 'endpoint' | 'store'

type Installation = 'install' | 'toolUpdate'
type OtherProblem = Exclude<ProblemKind, Installation>
type Tool = Exclude<keyof typeof installTargetCodes, 'opencode'>
type ToolCode = typeof installTargetCodes[Tool]
type Reason = keyof typeof problemReasonCodes
type ReasonCode = typeof problemReasonCodes[Reason]
type InstallationReasonCode = typeof problemReasonCodes[Extract<Reason, InstallFailureReason>]

export type ProblemIdentity =
  | { readonly kind: Installation; readonly target: Tool; readonly step: InstallFailureStep; readonly reason: InstallFailureReason }
  | { readonly kind: OtherProblem; readonly target: Tool | 'app'; readonly reason: Reason }

export type ProblemCode =
  | `${typeof problemPlans[Installation]['code']}-${ToolCode}-${InstallFailureStepCode}-${InstallationReasonCode}`
  | `${typeof problemPlans[OtherProblem]['code']}-${ToolCode | 'app'}-${ReasonCode}`

/** 次数按出现日和编号去重。一天里的第一份保留当时的版本，补送时不重算。 */
export interface ProblemCount {
  readonly schema: 1
  readonly day: string
  readonly version: string
  readonly os: 'windows' | 'macos' | 'linux'
  readonly code: ProblemCode
  readonly count: 1
}

/** 明细只多两个字段。只送计划内的结论和变化的种类，旧值和新值都不送。 */
export interface ProblemReport extends ProblemCount {
  readonly checks: Readonly<Partial<Record<ProblemCheck, ProblemCheckResult>>>
  readonly changes: readonly ProblemChange[]
}
