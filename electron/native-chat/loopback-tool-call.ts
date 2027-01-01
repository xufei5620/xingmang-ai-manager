import { isRecord } from '../input-guards'

const TOOL_NAME = /^[\w.:-]{1,128}$/

function named(value: unknown): string | undefined {
  return typeof value === 'string' && TOOL_NAME.test(value) ? value : undefined
}

/**
 * The tool whose arguments the model has just begun to write, from one streamed
 * line. The tool itself only says so once they are complete, which for a long
 * file is minutes later. Only the name is read, never the arguments.
 */
export function readToolCallName(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined
  if (parsed.type === 'response.output_item.added' && isRecord(parsed.item)) {
    const { type, name } = parsed.item
    return type === 'function_call' || type === 'custom_tool_call' ? named(name) : undefined
  }
  if (!Array.isArray(parsed.choices)) return undefined
  for (const choice of parsed.choices) {
    const calls = isRecord(choice) && isRecord(choice.delta) ? choice.delta.tool_calls : undefined
    if (!Array.isArray(calls)) continue
    for (const call of calls) {
      const name = isRecord(call) && isRecord(call.function) ? named(call.function.name) : undefined
      if (name) return name
    }
  }
  return undefined
}
