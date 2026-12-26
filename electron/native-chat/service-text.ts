import { redactSecretPatterns } from '../redaction-patterns'
import { CHAT_CONVERSATION_TITLE_MAX_LENGTH } from '../ui-bridge/core/chat-contract'
import { nativeChatIndexLimits } from './service-index-codec'

const invisible = /[\0-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff\ufffd]+/g

/** Never cuts a character in half, and says that something is missing. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit - 1)
  return cut.replace(/[\ud800-\udbff]$/, '').trimEnd() + '…'
}

function oneLine(text: string, limit: number): string | null {
  // Redact before cutting: half a secret is no longer recognised as one.
  const line = redactSecretPatterns(text.slice(0, 20_000)).replace(invisible, ' ').replace(/\s+/g, ' ').trim()
  // Joining two lines or cutting one can make up something that looks like a secret.
  const short = shorten(line, limit)
  return short && !/\b(?:sk-|gh[pousr]_|Bearer\s)/i.test(short) && redactSecretPatterns(short) === short ? short : null
}

/** For the list: what was said last, on one line. */
export function previewOf(text: string): string | null {
  return oneLine(text, nativeChatIndexLimits.preview)
}

/** The first line of the first message names the conversation until the customer does. */
export function titleOf(text: string): string | null {
  const first = text.split(/[\r\n]+/).find(line => /[\p{L}\p{N}]/u.test(line))
  return first ? oneLine(first, 30) : null
}

/** What the customer typed as a name, or null if it cannot be one. */
export function customerTitle(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const title = input.trim()
  if (!title || [...title].length > CHAT_CONVERSATION_TITLE_MAX_LENGTH || title.replace(invisible, '') !== title) return null
  return oneLine(title, nativeChatIndexLimits.title) === title ? title : null
}
