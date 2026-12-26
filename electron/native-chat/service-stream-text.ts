import { redactSecretPatterns } from '../redaction-patterns'

// The guard already redacts runtime secrets across adapter fragments. Keep
// a trailing candidate for the shared pattern redactor too. Otherwise an
// incomplete key at a 50 ms boundary may not be recognizable in either half.
// Look only at a bounded suffix, not the entire accumulated answer.
const OPEN_CREDENTIAL = /(?:\b(?:sk-|xai-|gh[pousr]_|github_pat_|glpat-|AIza|eyJ|AKIA|ASIA|AKID|LTAI)[\w.-]*|\bBearer[ \t]+[\w.~+/=-]*|(?:api[_-]?key|token|secret|password|passwd|authorization)["']?[ \t]*[:=][ \t]*["']?[^\s"',;]*|--(?:api[_-]?key|key|token|secret|password|passwd|auth)[ \t]+[^\s"',;]*)$/i

function publishableLength(buffered: string): number {
  const start = Math.max(0, buffered.length - 4096)
  const index = buffered.slice(start).search(OPEN_CREDENTIAL)
  return index === -1 ? buffered.length : start + index
}

export function takeStreamDelta(previous: string, buffered: string, final: boolean): { delta: string; remaining: string } {
  // A batch may have ended inside the marker itself (e.g. "sk" then
  // "-..."). Include just enough already public context to recognize it.
  const prefix = previous.slice(-64)
  const combined = prefix + buffered
  const end = final ? combined.length : publishableLength(combined)
  if (end <= prefix.length) return { delta: '', remaining: buffered }
  const safe = redactSecretPatterns(combined.slice(0, end))
  let common = 0
  while (common < prefix.length && safe[common] === prefix[common]) common++
  return { delta: safe.slice(common), remaining: combined.slice(end) }
}

// Codex can return only the final message after streaming commentary first.
// Match the longest suffix/prefix overlap in linear time, even if output
// contains megabytes of the same characters.
export function missingFinalText(streamed: string, final: string): string {
  if (final.startsWith(streamed)) return final.slice(streamed.length)
  if (streamed.endsWith(final) || streamed.startsWith(final)) return ''
  const limit = Math.min(streamed.length, final.length)
  const prefix = new Uint32Array(limit)
  function extend(length: number, char: string): number {
    while (length && final[length] !== char) length = prefix[length - 1]
    return final[length] === char ? length + 1 : length
  }
  for (let i = 1; i < limit; i++) prefix[i] = extend(prefix[i - 1], final[i])
  let matched = 0
  for (let i = streamed.length - limit; i < streamed.length; i++) matched = extend(matched, streamed[i])
  return final.slice(matched)
}
