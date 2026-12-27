import path from 'node:path'

/** 别家版本的参考文件放在这个文件夹里。它不算成品，也不会写进客户的项目。 */
export const referenceDirectoryName = '_xingmang_reference'

// 带上 .git，AI 就能从副本里往外推代码，还会把客户的提交历史改乱。
// 在 git 的工作树和子模块里，.git 是一个文件，指着客户真正的仓库，所以不分文件还是文件夹。
const versionControlNames = new Set(['.git', '.hg', '.svn'])
// 只放「照着清单能重新装出来」的。dist、build、vendor 不在里面：那可能就是客户要的成品。
const reinstallableDirectories = new Set([
  'node_modules', 'bower_components', '__pycache__', '.venv', 'venv',
  '.gradle', '.next', '.nuxt', '.turbo', '.parcel-cache', '.pytest_cache', '.mypy_cache',
])

export function isVersionControlPath(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => versionControlNames.has(segment.toLowerCase()))
}

export type DirectoryRule = 'version-control' | 'dependencies' | 'reference' | null

export function classifyDirectory(name: string, atRoot: boolean): DirectoryRule {
  const key = name.toLowerCase()
  if (versionControlNames.has(key)) return 'version-control'
  if (reinstallableDirectories.has(key)) return 'dependencies'
  return atRoot && key === referenceDirectoryName ? 'reference' : null
}

const secretNames = new Set([
  '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.htpasswd',
  'credentials.json', 'secrets.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
])
const secretExtensions = new Set(['.pem', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk'])
// Keynote 演示文稿也叫 .key，动辄几兆；真的私钥只有几 KB。
const largestKeyFileBytes = 64 * 1024

/** 看着像密钥的文件。宁可多认几个：客户能点「仍要提供」，发出去了却收不回来。 */
export function looksLikeSecretFile(name: string, sizeBytes: number): boolean {
  const key = name.toLowerCase()
  if (key === '.env' || key.startsWith('.env.')) return !/\.(example|sample|template)$/.test(key)
  if (secretNames.has(key) || secretExtensions.has(path.posix.extname(key))) return true
  if (key.endsWith('.key')) return sizeBytes <= largestKeyFileBytes
  return /^service-?account.*\.json$/.test(key)
}

const windowsReservedName = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

/**
 * 清单和账本存在客户能改的位置，读回来的相对位置要当成外来的看：不许绝对、不许往上走，
 * Windows 上还不许冒号（会写进另一条数据流）、保留名和结尾的点、空格（系统会悄悄换成别的文件）。
 */
export function isSafeRelativePath(value: unknown, platform: NodeJS.Platform = process.platform): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0')) return false
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false
  return value.split('/').every((segment) => {
    if (segment === '' || segment === '.' || segment === '..') return false
    if (platform !== 'win32') return true
    return !/[\\:*?"<>|\u0000-\u001f]/.test(segment) && !/[. ]$/.test(segment) && !windowsReservedName.test(segment)
  })
}

export function resolveInside(root: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) throw new Error('文件位置无效')
  return path.join(root, ...relativePath.split('/'))
}

const longestNameSize = 255
/** 点后面这么长的不是后缀名，是名字的一部分。 */
const longestExtensionSize = 32
const longestLabelSize = 60

/** Windows 按 UTF-16 数，Linux 按字节数。Mac 的说法不一，照更严的字节数。 */
function measureName(name: string, platform: NodeJS.Platform): number {
  return platform === 'win32' ? name.length : Buffer.byteLength(name)
}

/** 截到放得下为止，只在整个字的边上断开，表情和带声调的字不会剩半个。 */
function shortenName(name: string, size: number, platform: NodeJS.Platform): string {
  if (measureName(name, platform) <= size) return name
  let kept = ''
  for (const { segment } of new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(name)) {
    if (measureName(kept + segment, platform) > size) break
    kept += segment
  }
  return kept
}

/** 「保留两份」时这一版用的名字：价目表（Codex）.xlsx。第二次起再带序号。原来的名字太长就截短，不然系统不让建。 */
export function buildCopyPath(relativePath: string, displayName: string, index: number, platform: NodeJS.Platform = process.platform): string {
  const directory = path.posix.dirname(relativePath)
  const parsed = path.posix.parse(relativePath)
  const { name, ext } = measureName(parsed.ext, platform) > longestExtensionSize ? { name: parsed.base, ext: '' } : parsed
  const label = shortenName(displayName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim(), longestLabelSize, platform) || 'AI'
  const suffix = `（${index === 1 ? label : `${label} ${index}`}）${ext}`
  const copy = `${shortenName(name, longestNameSize - measureName(suffix, platform), platform)}${suffix}`
  return directory === '.' ? copy : `${directory}/${copy}`
}

const titleLeadIn = /^(请|麻烦|帮我|帮忙|给我的?|将|把|撰写|制作|重新设计|设计|做|写|画|一个|一张|一份|个)+/

// 「为花店制作官网」取「花店官网」。「为什么……」不是这种说法，原样留着。
const titlePurpose = /^为(?!什么)([^，。,！!？?；;\s]+?)(?:重新设计|设计|制作|撰写|做|写|画)(?:一个|一张|一份)?/

/** 从第一句话里取几个字当群聊和新文件夹的名字。 */
export function deriveGroupTitle(text: string): string {
  const firstClause = text.trim().replace(titleLeadIn, '').replace(titlePurpose, '$1').split(/[，。,！!？?；;\s]/)[0] ?? ''
  const cleaned = [...firstClause.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')].slice(0, 12).join('').replace(/[. ]+$/, '')
  return cleaned === '' || windowsReservedName.test(cleaned) || /^\.+$/.test(cleaned) ? '新建群聊' : cleaned
}
