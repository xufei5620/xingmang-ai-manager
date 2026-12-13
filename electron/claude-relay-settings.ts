import { createHash } from 'node:crypto'
import { isRecord } from './input-guards'
import { isManagedClaudeModelPicker } from './claude-model-picker'

// 只记本次加了什么。型号和菜单用摘要比对，不能把 env、地址、凭据或用户其他设置复制进记录。
export interface ClaudeRelayFields {
  deny: string[]
  emptyDeny?: boolean
  preflight?: boolean
  model?: string
  // false 表示由用户决定，含后来主动删除。缺省表示从来没设置过，可以补上。
  defaultModel?: string | false
  picker?: string | false
}

function digest(value: unknown): string | undefined {
  return value === undefined ? undefined : createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function storedDigest(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined
}

export function readClaudeRelayFields(value: unknown, tools: readonly string[]): ClaudeRelayFields | undefined {
  if (!isRecord(value)) return undefined
  const deny = Array.isArray(value.deny) ? value.deny : []
  return {
    deny: tools.filter((tool) => deny.includes(tool)),
    emptyDeny: value.emptyDeny === true || undefined,
    preflight: value.preflight === true || undefined,
    model: storedDigest(value.model),
    defaultModel: value.defaultModel === false ? false : storedDigest(value.defaultModel),
    picker: value.picker === false ? false : storedDigest(value.picker),
  }
}

function denyList(settings: Record<string, unknown>): unknown[] | undefined {
  return isRecord(settings.permissions) && Array.isArray(settings.permissions.deny) ? settings.permissions.deny : undefined
}

function defaultModel(settings: Record<string, unknown>): unknown {
  return isRecord(settings.env) ? settings.env.ANTHROPIC_DEFAULT_MODEL : undefined
}

export function userSelectedClaudeValue(value: unknown, mark: string | false | undefined): boolean {
  return mark === false || digest(value) !== mark
}

/** Default 和菜单按上次实际写入的值认领。用户自己的选择和主动删除，在以后每次合并时都保留。 */
export function preserveClaudeModelChoices(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  previous: ClaudeRelayFields | undefined,
): void {
  const value = defaultModel(before)
  if (isRecord(after.env) && userSelectedClaudeValue(value, previous?.defaultModel)) {
    if (value === undefined) delete after.env.ANTHROPIC_DEFAULT_MODEL
    else after.env.ANTHROPIC_DEFAULT_MODEL = value
  }
  if (userSelectedClaudeValue(before.modelPicker, previous?.picker)) {
    if (before.modelPicker === undefined) delete after.modelPicker
    else after.modelPicker = before.modelPicker
  }
}

function choiceMark(from: unknown, to: unknown, previous: string | false | undefined): string | false | undefined {
  if (digest(from) === digest(to) && userSelectedClaudeValue(from, previous)) return false
  return digest(to)
}

export function updatedClaudeRelayFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  previous: ClaudeRelayFields | undefined,
  tools: readonly string[],
  savedModel: boolean,
): ClaudeRelayFields {
  const old = denyList(before)
  const deny = tools.filter((tool) => denyList(after)?.includes(tool)
    && (!old?.includes(tool) || previous?.deny.includes(tool)))
  return {
    deny,
    emptyDeny: (old?.length === 0 || previous?.emptyDeny) || undefined,
    preflight: after.skipWebFetchPreflight === true && (before.skipWebFetchPreflight === undefined || previous?.preflight) || undefined,
    model: savedModel && !previous ? digest(after.model) : choiceMark(before.model, after.model, previous?.model) || undefined,
    defaultModel: choiceMark(defaultModel(before), defaultModel(after), previous?.defaultModel),
    picker: choiceMark(before.modelPicker, after.modelPicker, previous?.picker),
  }
}

export function withdrawClaudeRelayFields(settings: Record<string, unknown>, fields: ClaudeRelayFields | undefined): void {
  // 老快照没有逐项归属，不能据此放开客户的 deny 或改环境变量。原来接中转的顶层型号仍按旧规则撤回。
  if (!fields || (fields.model && digest(settings.model) === fields.model)) delete settings.model
  if (!fields) return
  if (fields.preflight && settings.skipWebFetchPreflight === true) delete settings.skipWebFetchPreflight
  if (fields.defaultModel && isRecord(settings.env) && digest(defaultModel(settings)) === fields.defaultModel) {
    delete settings.env.ANTHROPIC_DEFAULT_MODEL
  }
  if (fields.picker && isManagedClaudeModelPicker(settings.modelPicker) && digest(settings.modelPicker) === fields.picker) {
    delete settings.modelPicker
  }
  const list = denyList(settings)
  if (!list || !isRecord(settings.permissions)) return
  for (const tool of fields.deny) {
    const index = list.indexOf(tool)
    if (index !== -1) list.splice(index, 1)
  }
  if (fields.deny.length && !list.length && !fields.emptyDeny) delete settings.permissions.deny
  if (Object.keys(settings.permissions).length === 0) delete settings.permissions
}
