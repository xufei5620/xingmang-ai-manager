import type { ChatApprovalShowCommandReason } from '../ui-bridge/core/chat-contract'

// These labels only help the customer to read a command. They never make one
// safe: every command is still asked about, and shown in full unless we are
// certain that it merely reads. Whatever is not recognised must say so.

const start = String.raw`(?:^|[\s;&|(){}])`
const end = String.raw`(?=$|[\s;&|(){}])`

function program(names: string): RegExp {
  return new RegExp(`${start}(?:[^\\s;&|]*[\\\\/])?(?:${names})(?:\\.(?:exe|cmd|bat|com))?${end}`, 'i')
}

const deleting = [
  program('rm|rmdir|rd|del|erase|unlink|shred|srm|sdelete|rimraf|del-cli|trash|trash-put|truncate|diskpart|mkfs(?:\\.\\w+)?|wipefs'),
  program('remove-item|ri|remove-itemproperty|rp|clear-item|cli|clear-content|clc|clear-recyclebin|clear-disk|format-volume|remove-partition'),
  /(?:^|[\s;&|])format(?:\.com)?\s+[a-z]:/i,
  /\bcipher(?:\.exe)?\s.*\/w/i,
  /\brobocopy(?:\.exe)?\s.*\/(?:mir|purge|move?)\b/i,
  /\b(?:rsync|rclone)\s.*(?:--delete|--remove-source|\s(?:sync|purge|delete|deletefile)\s)/i,
  /\s-(?:delete|exec(?:dir)?\s+\S*(?:rm|unlink|shred))\b/i,
  // Direct calls from PowerShell, Node, Python and similar one-liners.
  /(?:::|\.)\s*(?:delete|deletefile|deletedirectory|remove|removesync|removedirs|rm|rmsync|rmdir|rmdirsync|rmtree|unlink|unlinksync|emptydir|emptydirsync|send2trash)\s*\(/i,
]

// Git loses work in more ways than deleting: these throw away edits that were
// never committed, or the only name by which a commit can still be found.
const gitDiscards = [
  /^(?:rm|clean|restore|filter-branch|filter-repo|gc|prune)$/i,
  /^reset\b.*\s--(?:hard|merge|keep)\b/i,
  /^checkout\b.*(?:\s--(?:\s|$)|\s(?:-f|--force|--ours|--theirs)(?=\s|$)|\s\.{1,2}(?=[\s/\\]|$))/i,
  /^switch\b.*\s(?:-f|--force|--discard-changes)(?=\s|$)/i,
  /^stash\s+(?:drop|clear|pop)\b/i,
  /^(?:branch|tag)\b.*\s(?:-[a-z]*d[a-z]*|--delete)(?=\s|$)/i,
  /^(?:worktree|remote|submodule|notes)\s+(?:remove|rm|prune|deinit)\b/i,
  /^reflog\s+(?:expire|delete)\b/i,
  /^update-ref\b.*\s(?:-d|--delete)\b/i,
  /^push\b.*\s(?:-f|--force(?:-with-lease)?|--delete|-d|--mirror|--prune|\+\S+|:\S+)(?=[\s=]|$)/i,
]

function discardsInGit(part: string): boolean {
  const found = /(?:^|[\s/\\])git(?:\.exe)?\s+(.*)$/i.exec(part)
  if (!found) return false
  // Options before the subcommand may carry a value of their own.
  const args = found[1].replace(/^(?:(?:-c|-C|--git-dir|--work-tree|--namespace)\s+\S+\s+|-\S+\s+)+/, '')
  return gitDiscards.some(pattern => pattern.test(args) || pattern.test(args.split(/\s/)[0]))
}

/** Codex runs everything through the login shell. The customer's question is what is inside. */
function unwrapShell(command: string): string {
  const wrapped = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(?:'([^']*)'|"([^"$`\\]*)"|([\w./-]+))$/.exec(command.trim())
  return wrapped ? wrapped[1] ?? wrapped[2] ?? wrapped[3] : command
}

const readers = /^(?:ls|dir|pwd|cat|type|head|tail|wc|echo|grep|rg|get-content|get-childitem|get-location|git\s+(?:status|diff|log|show|blame|rev-parse|ls-files))(?=\s|$)/i

// Only what stays inside the project and cannot start or write anything. An
// option may do both (`git log --output`, `rg --pre`), so few are let through.
function onlyReads(command: string): boolean {
  const text = command.trim()
  if (!readers.test(text) || !/^[\w./\\ =:@,'"*+-]+$/.test(text)) return false
  return text.split(/\s+/).slice(1).every(arg => {
    const value = arg.replace(/['"]/g, '')
    return !/^(?:[\\/]|[a-z]:)|(?:^|[\\/=])\.\.(?:[\\/]|$)/i.test(value) && !/^--?(?:o|output|pre|ext-diff|textconv|open-files-in-pager|hostname-bin)/i.test(value)
      && !/=[\\/]|=[a-z]:/i.test(value)
  })
}

export function commandReasons(command: string, purpose?: string): ChatApprovalShowCommandReason[] {
  const reasons: ChatApprovalShowCommandReason[] = []
  if (!purpose || purpose === command) reasons.push({ code: 'missing-purpose' })
  const inner = unwrapShell(command)
  const count = inner.split(/&&|\|\||[|;&\n]/).filter(part => part.trim()).length
  if (count > 1) reasons.push({ code: 'chained-commands', commandCount: count })
  if (/\b(?:sudo|doas|runas|pkexec|gsudo|Start-Process\s+.*-Verb\s+RunAs)\b/i.test(inner)) reasons.push({ code: 'requires-elevation' })
  // Quoting and escaping split a word for us but not for the shell, so look at it both ways.
  const spaced = inner.replace(/["',\[\]]+/g, ' ')
  const joined = inner.replace(/["'\\^`]+/g, '')
  const deletes = [inner, spaced, joined].some(text => deleting.some(pattern => pattern.test(text))
    || text.split(/&&|\|\||[|;&\n(){}]/).some(discardsInGit))
  if (deletes) reasons.push({ code: 'ambiguous-delete' })
  else if (!onlyReads(inner)) reasons.push({ code: 'unrecognized-command' })
  return reasons
}
