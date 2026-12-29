/**
 * 让 Codex 桌面端直接连星芒，不经过客户自己的 VPN、代理软件。
 *
 * 命令行工具是星芒带着环境变量打开的，NO_PROXY 直接给它就行（relay-no-proxy.ts）。桌面端不行：Windows 上它由系统
 * 激活，环境变量带不进去；客户平时也多半从开始菜单、程序坞直接开。Codex 启动时会读配置文件夹里的 `.env`，盖过环境里
 * 同名的那个，所以写在这里。2026-12-28 在 Windows 上拿 0.177.4 和 0.163.0 真跑过：长连接关着的型号（非 GPT 的都是）
 * 跟着系统代理走，代理不转发星芒、或者软件退了设置还留着，就一直重连；`.env` 里有这一行就都连上了。
 *
 * 只加、只删自己这几行，客户写的一个字不动；客户自己在里面写过 NO_PROXY 的，听他的，不加。
 */
import path from 'node:path'
import { macosCodexShellNoProxy } from './macos-platform'
import { mergeNoProxy } from './relay-no-proxy'
import { ensureSafeDataDirectory, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File } from './safe-local-data'

const label = 'Codex 文件夹中的额外设置'
const maximumDotenvBytes = 256 * 1024
const blockStart = '# 星芒AI管理工具 开始：让 Codex 直接连接星芒'
// 加之前是什么样记在结尾这一行上，撤的时候才还得回原样：没有这份文件、有内容但最后没换行，或者都不是。
const blockEnd = '# 星芒AI管理工具 结束'
const blockEndCreated = `${blockEnd}（这份文件由星芒创建）`
const blockEndUnterminated = `${blockEnd}（前一行原来没有换行）`
const blockEnds = [blockEnd, blockEndCreated, blockEndUnterminated]

// 首页里的 Codex 对话连的是本机转发，靠环境里的 NO_PROXY 不走代理（native-chat/codex/launch-config.ts）。这份文件会
// 盖过那一个，所以本机地址也得写上。
const loopbackHosts = ['127.0.0.1', 'localhost', '::1']

// 写进文件的地址只能是字面量。引号、换行、反斜杠、变量引用一律不收。
const plainNoProxyPattern = /^[\w.\-*:/[\]%, ]+$/

// Codex 启动时由 dotenvy 在单引号外展开这一处固定引用。终端给的是当次的地址（非空才带前导逗号），
// 从程序坞单独启动时展开为空。不要把终端里的值写入共用文件，也不要读或执行客户的启动文件。
const macosSuffix = '${' + macosCodexShellNoProxy + '}'
const ownVariablePattern = /^(?:NO_PROXY|no_proxy)='[^']*'$/

function isOwnVariable(line: string): boolean {
  const trimmed = line.trimEnd()
  return ownVariablePattern.test(trimmed.endsWith(macosSuffix) ? trimmed.slice(0, -macosSuffix.length) : trimmed)
}

/**
 * 去掉星芒加的那几行，回到加之前的样子；null = 原来没有这份文件，客户后来也没往里写东西。客户加在这几行中间的
 * 留下；结尾那行被客户删了的，只去掉开头和紧跟着的那两行，不往下吞客户的内容。
 */
export function stripCodexRelayDotenv(content: string): string | null {
  const lines = content.split('\n')
  const kept: string[] = []
  let created = false
  let unterminatedAt = -1
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].trimEnd() !== blockStart) {
      kept.push(lines[index])
      continue
    }
    const nextStart = lines.findIndex((line, at) => at > index && line.trimEnd() === blockStart)
    let end = lines.findIndex((line, at) => at > index && blockEnds.includes(line.trimEnd()))
    if (nextStart !== -1 && end > nextStart) end = -1
    if (end === -1) {
      while (index + 1 < lines.length && isOwnVariable(lines[index + 1])) index++
      continue
    }
    const marker = lines[end].trimEnd()
    if (marker === blockEndCreated) created = true
    if (marker === blockEndUnterminated) unterminatedAt = kept.length
    kept.push(...lines.slice(index + 1, end).filter((line) => !isOwnVariable(line)))
    index = end
  }
  // 客户没有在后面新加内容时，连当初补上的那个换行一起拿掉。
  if (unterminatedAt > 0 && kept.length === unterminatedAt + 1 && !kept[unterminatedAt]) kept.pop()
  const own = kept.join('\n')
  return created && !own ? null : own
}

/** 除了星芒加的那几行，里面没有别的内容。检查页据此不把它当成客户的额外设置。 */
export function codexDotenvIsOnlyRelayBlock(content: string): boolean {
  return content.includes(blockStart) && !stripCodexRelayDotenv(content)?.trim()
}

/**
 * 改好以后的整份内容，null = 不该有这份文件。host 是刚试过能直接连的那条线路，null = 直接连不上，撤掉。
 * inheritedNoProxy = 电脑里原来的 NO_PROXY：`.env` 会盖过它，得一起带上。
 */
export function buildCodexRelayDotenv(
  current: string | null,
  host: string | null,
  inheritedNoProxy: readonly (string | undefined)[] = [],
  platform?: NodeJS.Platform,
): string | null {
  const own = current === null ? null : stripCodexRelayDotenv(current)
  if (host === null || (own !== null && /^\s*(?:export\s+)?no_proxy\s*=/im.test(own))) return own
  const merged = mergeNoProxy(inheritedNoProxy, [host, ...loopbackHosts])
  if (!plainNoProxyPattern.test(merged)) return own
  const value = `'${merged}'${platform === 'darwin' ? macosSuffix : ''}`
  const unterminated = Boolean(own) && !own?.endsWith('\n')
  const end = own === null ? blockEndCreated : unterminated ? blockEndUnterminated : blockEnd
  return `${own ?? ''}${unterminated ? '\n' : ''}${blockStart}\nNO_PROXY=${value}\nno_proxy=${value}\n${end}\n`
}

/**
 * 按这一次试出来的线路改 `.env`，没变化不写盘；原来没有这份文件的，撤的时候删掉。existingOnly = 只改已经写过的，
 * 没写过的不新加。
 */
export async function syncCodexRelayDotenv(
  codexHome: string,
  host: string | null,
  env: NodeJS.ProcessEnv,
  existingOnly = false,
  platform?: NodeJS.Platform,
): Promise<boolean> {
  const file = path.join(codexHome, '.env')
  const current = await readSafeUtf8File(file, label, maximumDotenvBytes)
  if ((existingOnly || host === null) && !current?.includes(blockStart)) return false
  // 老记事本存的 GBK、UTF-16：按 UTF-8 读进来已经丢了原来的字节，再整份写回客户的中文就永久成了乱码。一个字节都不写。
  if (current !== null && /[\0\uFFFD]/.test(current)) throw new Error(`${label}不是 UTF-8 编码，未作修改`)
  const inherited = Object.entries(env).filter(([key]) => key.toUpperCase() === 'NO_PROXY').map(([, value]) => value)
  const next = buildCodexRelayDotenv(current, host, inherited, platform)
  if (next === current) return false
  if (next === null) {
    await removeSafeDataFile(file, label)
    return true
  }
  ensureSafeDataDirectory(codexHome, label)
  await writeAtomicSafeUtf8File(file, next, label)
  return true
}
