/** Each one adds its instructions to the message, and the customer pays for them. */
export const maxSkillsPerMessage = 8

/**
 * A skill's name is written by whoever made the skill, so only a plain line of
 * text is shown or handed to a tool: no control or direction marks, nothing
 * that reads as a path.
 */
export function isPlainSkillName(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 64 && value.trim() === value
    && !/[\p{C}\p{Zl}\p{Zp}\\/]|\.\./u.test(value) && !/^[$.-]/.test(value)
}

// An amount such as `$100` on a line of its own is the customer's own text.
const mention = String.raw`\$\p{L}[\p{L}\p{N}._:-]*`
const onlyMention = new RegExp(`^${mention}$`, 'u')
const mentionsFirst = new RegExp(`^(${mention}(?: ${mention})*)\\n\\n`, 'u')

/** Codex reads `$name` in the text. A name with a space or an unusual character in it cannot be written that way, and goes without. */
export function toSkillMention(name: string): string | null {
  return onlyMention.test(`$${name}`) ? `$${name}` : null
}

/** The other way round, for a message read back from Codex: the customer never typed that first line. */
export function splitSkillMentions(text: string): { readonly text: string; readonly skillIds: readonly string[] } {
  const found = mentionsFirst.exec(text)
  return found ? { text: text.slice(found[0].length), skillIds: found[1]!.split(' ').map((part) => part.slice(1)) } : { text, skillIds: [] }
}
