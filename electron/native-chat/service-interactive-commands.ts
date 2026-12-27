import type { ChatApprovalShowCommandReason } from '../ui-bridge/core/chat-contract'

// These labels only help the customer to read a command. They never make one
// safe: every command is still asked about, and shown in full unless we are
// certain that it merely reads. Whatever is not recognised must say so.

const deleters = ('rm|rmdir|rd|del|erase|unlink|shred|srm|sdelete|rimraf|del-cli|trash|trash-put|truncate|diskpart|mkfs|wipefs'
  + '|remove-item|ri|remove-itemproperty|rp|clear-item|cli|clear-content|clc|clear-recyclebin|clear-disk|format-volume|remove-partition')
const deleting = [
  /(?:^|[\s;&|])format(?:\.com)?\s+[a-z]:/i,
  /\bcipher(?:\.exe)?\s.*\/w/i,
  /\brobocopy(?:\.exe)?\s.*\/(?:mir|purge|move?)\b/i,
  /\b(?:rsync|rclone)\s.*(?:--delete|--remove-source|\s(?:sync|purge|delete|deletefile)\s)/i,
  /\s-(?:delete|exec(?:dir)?\s+\S*(?:rm|unlink|shred))\b/i,
  // Direct calls from PowerShell, Node, Python and similar one-liners.
  /(?:::|\.)\s*(?:delete|deletefile|deletedirectory|remove|removesync|removedirs|rm|rmsync|rmdir|rmdirsync|rmtree|unlink|unlinksync|emptydir|emptydirsync|send2trash)\s*\(/i,
]

// A program is named by the first word: `npm run cli` and a commit about a
// trash icon delete nothing. Some programs run the one that follows, though.
const path = String.raw`(?:\S*[\\/])?`
const suffix = String.raw`(?:\.(?:exe|cmd|bat|com))?(?=\s|$)`
const mkfs = String.raw`|mkfs\.\w+`
const leading = /^\s*(?:(?:[A-Za-z_]\w*=\S*|do|then|else|if|while|until|!|@)\s+)*/i
const deletesFirst = new RegExp(`^${path}(?:${deleters}${mkfs})${suffix}`, 'i')
const deletesLater = new RegExp(`\\s${path}(?:${deleters}${mkfs})${suffix}`, 'i')
const runsAnother = new RegExp(`^${path}(?:sudo|doas|gsudo|runas|pkexec|env|time|timeout|nohup|nice|ionice|setsid|stdbuf|command|builtin|exec|eval|start|call|cmd|sh|bash|zsh|dash|fish|powershell|pwsh`
  + `|xargs|parallel|watch|busybox|toybox|wsl|ssh|docker|podman|npx|pnpx|bunx|corepack|(?:npm|pnpm|yarn|bun)\\s+(?:exec|x|dlx|rimraf|del-cli|trash)|invoke-expression|iex|invoke-command|icm|start-process|saps)${suffix}`, 'i')

function startsDeleter(part: string): boolean {
  const text = part.replace(leading, '')
  return deletesFirst.test(text) || (runsAnother.test(text) && deletesLater.test(text))
}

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

/**
 * Codex runs everything through the login shell. The customer's question is
 * what is inside, but only a shell of the system itself is known to run just
 * that: one of the same name may lie anywhere.
 */
function unwrapShell(command: string): string {
  const wrapped = /^(?:\/usr)?\/bin\/(?:ba|z|da)?sh -l?c (?:'([^']*)'|"([^"$`\\!]*)"|([\w./-]+))$/.exec(command.trim())
  return wrapped ? wrapped[1] ?? wrapped[2] ?? wrapped[3] : command
}

// Every option that may appear, per program. Many others would write a file,
// start a program, follow links out of the project or read a list of paths.
const count = String.raw`-\d+|-n|--lines`
const unixReaders: Record<string, RegExp> = {
  ls: /^-[1aAhlrRtSFd]+$/, pwd: /^-P$/, cat: /^-[nbs]+$/, echo: /^-n$/, wc: /^-[lwcm]+$/,
  head: new RegExp(`^(?:${count}|-c)$`), tail: new RegExp(`^(?:${count}|-c)$`),
  grep: /^-(?:[rniIHhlLcvwxEFo]+|[ABC]\d*)$/, rg: /^(?:-(?:[nilwFScvx]+|[ABC]\d*)|--files)$/,
  dir: /^(?!)/, type: /^(?!)/,
}
const gitReaders: Record<string, RegExp> = {
  status: /^(?:-s|-b|-sb|--short|--branch|--porcelain)$/,
  diff: /^(?:--stat|--cached|--staged|--name-only|--name-status|--no-color)$/,
  log: /^(?:-\d+|-n|-p|--oneline|--stat|--graph|--all|--decorate|--name-only|--name-status|--no-color)$/,
  show: /^(?:--stat|--oneline|--name-only|--name-status|--no-color)$/,
  blame: /^(?:-w|-s)$/, 'rev-parse': /^(?:--show-toplevel|--abbrev-ref|--short)$/, 'ls-files': /^(?:-m|-o|--modified|--others|--exclude-standard)$/,
}
const powershellReaders: Record<string, RegExp> = {
  'get-content': /^-(?:raw|totalcount|tail)$/i, 'get-childitem': /^-(?:recurse|force|name|file|directory)$/i, 'get-location': /^(?!)/,
}

/** Plain words only. Quotes may surround a word, never be part of it. Null for anything a shell might read differently. */
function plainWords(command: string): string[] | null {
  // This runs in the main process on whatever an AI wrote, so walk through it
  // once instead of letting a pattern look for the ends of quotes.
  const text = command.trim()
  const words: string[] = []
  let at = 0
  while (at < text.length) {
    if (text[at] === ' ') {
      at++
      continue
    }
    const quoted = text[at] === "'" || text[at] === '"'
    const from = quoted ? at + 1 : at
    const next = text.indexOf(quoted ? text[at] : ' ', from)
    if (quoted && next < 0) return null
    const to = next < 0 ? text.length : next
    const word = text.slice(from, to)
    at = quoted ? to + 1 : to
    if (!(quoted ? /^[\p{L}\p{N}_ ./=:+,\\-]*$/u : /^[\p{L}\p{N}_./=~\\-]+$/u).test(word) || (at < text.length && text[at] !== ' ')) return null
    words.push(word)
  }
  return words.length ? words : null
}

// Reading these inside the project is still something the customer should see.
const privateFile = /(?:^|\/)(?:\.env[^/]*|\.(?:npmrc|netrc|pypirc|pgpass|git-credentials|htpasswd|ssh|aws|kube|gnupg)|id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*\.(?:pem|key|pfx|p12|jks|keystore|kdbx|ppk)|[^/]*(?:secret|credential|password|passwd|token)[^/]*|auth\.json)(?:\/|$)/i

// Relative, without a drive, a provider such as `env:`, a wildcard or a way up.
function insideProject(word: string): boolean {
  return /^[\p{L}\p{N}_.][\p{L}\p{N}_./-]*$/u.test(word) && !word.split('/').some(part => /^\.{2,}$/.test(part))
}

/** Only what stays inside the project and cannot start or write anything. When in doubt, it does not. */
function onlyReads(command: string): boolean {
  const words = plainWords(command)
  if (!words) return false
  let [name, ...rest] = words
  let options = Object.hasOwn(unixReaders, name) ? unixReaders[name] : undefined
  const lower = name.toLowerCase()
  if (Object.hasOwn(powershellReaders, lower)) options = powershellReaders[lower]
  if (name === 'git') {
    [name, ...rest] = rest
    options = name && Object.hasOwn(gitReaders, name) ? gitReaders[name] : undefined
  }
  if (!options) return false
  const revisions = words[0] === 'git'
  const backslashes = Object.hasOwn(powershellReaders, lower)
  // What is searched for may contain spaces. It still has to pass as a place
  // inside the project: `grep 5 /etc/x` tells us not which word is which.
  const searches = name === 'grep' || name === 'rg'
  return rest.every(word => {
    if (word.startsWith('-')) return options.test(word)
    // Quoted, this is text to look for. It reads like an option all the same, so it is shown.
    if (word.includes(' -')) return false
    let place = searches ? word.replace(/[ ,=+]/g, '_') : word
    if (revisions) place = place.replace(/^([\w/.-]+?)(?:~\d*)+$/, '$1')
    // Only a separator to PowerShell. To the other shells it changes the next letter.
    if (backslashes) place = place.replaceAll('\\', '/')
    return insideProject(place) && !privateFile.test(place)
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
    || text.split(/&&|\|\||[|;&\n(){}`]/).some(part => startsDeleter(part) || discardsInGit(part)))
  if (deletes) reasons.push({ code: 'ambiguous-delete' })
  else if (!onlyReads(inner)) reasons.push({ code: 'unrecognized-command' })
  return reasons
}
