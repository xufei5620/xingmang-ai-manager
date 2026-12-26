import { createHash } from 'node:crypto'

/**
 * 一个软件是谁。客户点的“始终允许”按它记：程序的位置加签名，Mac 上是 Bundle ID 加签名。
 * 名字、窗口标题谁都能随便写，不参与。
 */
export interface ProgramIdentity {
  /** 给界面和 AI 用的编号，看不出位置。 */
  readonly id: string
  readonly platform: 'win32' | 'darwin'
  readonly program: string
  readonly signer: string | null
  /** 没有签名的才有：程序文件的校验值，换了文件就不是它了。 */
  readonly digest: string | null
}

export interface ProgramFacts {
  readonly platform: 'win32' | 'darwin'
  readonly executablePath: string
  readonly bundleId: string | null
  readonly signer: string | null
  readonly digest: string | null
}

const digestPattern = /^[a-f0-9]{64}$/
const bundleIdPattern = /^[A-Za-z0-9.-]{1,200}$/
const version = String.raw`\d+(?:\.\d+){1,3}`

/**
 * 应用商店装的软件每次更新都换一个带版本号的文件夹，自己更新的那一类放在 app-1.2.3 里。
 * 有签名的把版本号抹掉，客户不用每更新一次就重新允许；没签名的不抹。
 */
function withoutVersionFolder(path: string): string {
  return path
    .replace(new RegExp(String.raw`(\\windowsapps\\[a-z0-9.-]+)_${version}_[a-z0-9]*_[a-z0-9~.-]*_([a-z0-9]+)\\`), '$1_$2\\')
    .replace(new RegExp(String.raw`\\app-${version}\\`), '\\app\\')
}

/**
 * 只认本机盘上写全了的位置。共享盘、设备路径上的程序谁都可能换掉，给 null，一律不许操作。
 */
export function normalizeWindowsProgramPath(value: string): string | null {
  const path = value.replaceAll('/', '\\').replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '')
  if (!/^[A-Za-z]:\\[^\\]/.test(path) || /[<>"|?*\u0000-\u001f]/.test(path) || path.indexOf(':', 2) >= 0) return null
  const parts = path.split('\\')
  // Windows 会把末尾的点和空格吃掉，同一个文件能写成好几个名字。
  if (parts.slice(1).some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part))) return null
  return path.toLowerCase()
}

export function buildProgramIdentity(facts: ProgramFacts): ProgramIdentity | null {
  const signer = facts.signer?.trim() || null
  const digest = signer ? null : facts.digest
  if (!signer && (digest === null || !digestPattern.test(digest))) return null
  let program: string | null
  if (facts.platform === 'darwin') {
    // Bundle ID 写在包里谁都能抄，所以必须连签名一起认，没签名的靠校验值。
    program = facts.bundleId && bundleIdPattern.test(facts.bundleId) ? facts.bundleId.toLowerCase() : null
  } else {
    program = normalizeWindowsProgramPath(facts.executablePath)
    if (program && signer) program = withoutVersionFolder(program)
  }
  if (!program) return null
  const id = createHash('sha256').update(JSON.stringify([facts.platform, program, signer ?? digest])).digest('hex')
  return { id: `app-${id.slice(0, 32)}`, platform: facts.platform, program, signer, digest }
}

export interface ProgramGrant {
  readonly identity: ProgramIdentity
  readonly always: boolean
}

/**
 * - `always`：客户点过始终允许，还是同一个程序。
 * - `ask`：在名单里，每次问。
 * - `changed`：位置对得上，签名或文件换了。以前的“始终允许”不再算，当成新的来问。
 * - `none`：没在名单里。
 */
export type ProgramGrantMatch = 'always' | 'ask' | 'changed' | 'none'

export function matchProgramGrant(grants: readonly ProgramGrant[], identity: ProgramIdentity): ProgramGrantMatch {
  const same = grants.find((grant) => grant.identity.id === identity.id)
  if (same) return same.always ? 'always' : 'ask'
  return grants.some(({ identity: known }) => known.platform === identity.platform && known.program === identity.program) ? 'changed' : 'none'
}
