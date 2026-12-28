import { installReasonCodes, installStepCodes, installTargetCodes } from '../install-failure-codes'
import type { ProblemCode, ProblemIdentity } from './types'

// 已用过的编号不改名、不复用。时间是整组后台检查的上限，不能让原操作等它。
// 除了 disk，只读本次操作或已有快照的结论；没有结论就记 na，不启动整套诊断。
export const problemPlans = {
  install:     { code: 'P01', checks: ['os', 'runtime', 'tool', 'disk'], timeoutMs: 1500 },
  toolUpdate:  { code: 'P02', checks: ['os', 'tool', 'network', 'disk'], timeoutMs: 1500 },
  launch:      { code: 'P03', checks: ['os', 'runtime', 'tool', 'config'], timeoutMs: 250 },
  configure:   { code: 'P04', checks: ['config', 'tool', 'disk'], timeoutMs: 1500 },
  login:       { code: 'P05', checks: ['network', 'route', 'auth'], timeoutMs: 250 },
  switchRoute: { code: 'P06', checks: ['network', 'route', 'config'], timeoutMs: 250 },
  send:        { code: 'P07', checks: ['network', 'auth', 'config', 'tool'], timeoutMs: 250 },
  image:       { code: 'P08', checks: ['network', 'auth', 'disk'], timeoutMs: 1500 },
  video:       { code: 'P09', checks: ['network', 'auth', 'disk'], timeoutMs: 1500 },
  store:       { code: 'P10', checks: ['os', 'store', 'network'], timeoutMs: 250 },
  appUpdate:   { code: 'P11', checks: ['os', 'update', 'network', 'disk'], timeoutMs: 1500 },
  exit:        { code: 'P12', checks: ['exit', 'update'], timeoutMs: 250 },
  language:    { code: 'P13', checks: ['tool', 'language'], timeoutMs: 250 },
  save:        { code: 'P14', checks: ['write', 'disk'], timeoutMs: 1500 },
  afterUpdate: { code: 'P15', checks: ['update', 'tool', 'config', 'exit'], timeoutMs: 250 },
  payment:     { code: 'P16', checks: ['network', 'auth'], timeoutMs: 250 },
  hang:        { code: 'P17', checks: ['exit', 'update'], timeoutMs: 250 },
} as const

// 没有足够证据时由调用方明确选 unknown。取消、拼错的键、原始报错都不能变成一笔失败。
const { cancelled: _cancelled, ...installReasons } = installReasonCodes
// X-28 为了能读旧日报保留了已下架的工具，新问题不能用它。
const { opencode: _retired, ...toolCodes } = installTargetCodes
export const problemReasonCodes = {
  ...installReasons,
  missing: 'miss', configuration: 'cfg', authentication: 'auth', certificate: 'cert',
  proxy: 'proxy', store: 'store', language: 'lang', write: 'write', crash: 'crash', hang: 'hang',
} as const

function hasCode<T extends object>(table: T, key: unknown): key is keyof T {
  return typeof key === 'string' && Object.hasOwn(table, key)
}

/** 同一问题在两页显示也只有一个编号。只拼表里的常量，不拼错误对象或调用方给的字串。 */
export function buildProblemCode(input: ProblemIdentity): ProblemCode | null {
  const { kind, target, reason } = input
  if (!hasCode(problemPlans, kind) || !hasCode(problemReasonCodes, reason)) return null
  if (kind === 'install' || kind === 'toolUpdate') {
    const { step } = input
    if (!hasCode(toolCodes, target) || !hasCode(installStepCodes, step) || !hasCode(installReasons, reason)) return null
    return `${problemPlans[kind].code}-${toolCodes[target]}-${installStepCodes[step]}-${installReasons[reason]}`
  }
  if (target !== 'app' && !hasCode(toolCodes, target)) return null
  const tool = target === 'app' ? 'app' : toolCodes[target]
  return `${problemPlans[kind].code}-${tool}-${problemReasonCodes[reason]}`
}
