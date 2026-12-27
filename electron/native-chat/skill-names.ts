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

const mentionable = /^\p{L}[\p{L}\p{N}._:-]*$/u

/** Codex reads `$name` in the text. A name with a space or an unusual character in it cannot be written that way, and goes without. */
function skillLine(skillIds: readonly string[]): string {
  return skillIds.filter((name) => mentionable.test(name)).map((name) => `$${name}`).join(' ')
}

/** The line is written whatever the words already say: only then is it certain what to take off again. */
export function addSkillLine(text: string, skillIds: readonly string[]): string {
  const line = skillLine(skillIds)
  if (!line) return text
  return text.trim() ? `${line}\n\n${text}` : line
}

/**
 * The other way round, for a message read back from Codex. Customers begin
 * messages of their own with `$PATH`, so this is only for one we know to have
 * been sent with exactly these skills.
 */
export function removeSkillLine(text: string, skillIds: readonly string[]): string {
  const start = skillLine(skillIds) + '\n\n'
  return start.length > 2 && text.startsWith(start) ? text.slice(start.length) : text
}
