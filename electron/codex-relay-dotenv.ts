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
import { relayDirectHosts } from './relay-sites'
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

// 值原样放进单引号里。带引号、换行、反斜杠这类能跑出引号外面的一律不写，宁可这次不加。
const plainNoProxyPattern = /^[\w.\-*:/[\]%, ]+$/

/**
 * 去掉星芒加的那几行，回到加之前的样子；null = 原来没有这份文件，客户后来也没往里写东西。开头那行后面找不到
 * 结尾的（客户删过一半）只认开头那一行，不往下吞客户的内容。
 */
export function stripCodexRelayDotenv(content: string): string | null {
  const lines = content.split('\n')
  const kept: string[] = []
  let created = false
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].trimEnd() !== blockStart) {
      kept.push(lines[index])
      continue
    }
    const end = lines.findIndex((line, at) => at > index && at <= index + 3 && blockEnds.includes(line.trimEnd()))
    if (end === -1) continue
    const marker = lines[end].trimEnd()
    if (marker === blockEndCreated) created = true
    // 后面没有客户新加的内容时，连补上的那个换行一起拿掉。
    if (marker === blockEndUnterminated && kept.length && end === lines.length - 2 && !lines[end + 1]) return kept.join('\n')
    index = end
  }
  const own = kept.join('\n')
  return created && !own ? null : own
}

/** 除了星芒加的那几行，里面没有别的内容。检查页据此不把它当成客户的额外设置。 */
export function codexDotenvIsOnlyRelayBlock(content: string): boolean {
  return content.includes(blockStart) && !stripCodexRelayDotenv(content)?.trim()
}

/**
 * 改好以后的整份内容，null = 不该有这份文件。inheritedNoProxy = 电脑里原来的 NO_PROXY：`.env` 会盖过它，得一起带上。
 */
export function buildCodexRelayDotenv(
  current: string | null,
  direct: boolean,
  inheritedNoProxy: readonly (string | undefined)[] = [],
  hosts: readonly string[] = relayDirectHosts(),
): string | null {
  const own = current === null ? null : stripCodexRelayDotenv(current)
  if (!direct || (own !== null && /^\s*(?:export\s+)?no_proxy\s*=/im.test(own))) return own
  const merged = mergeNoProxy(inheritedNoProxy, [...hosts, ...loopbackHosts])
  if (!plainNoProxyPattern.test(merged)) return own
  const unterminated = Boolean(own) && !own?.endsWith('\n')
  const end = own === null ? blockEndCreated : unterminated ? blockEndUnterminated : blockEnd
  return `${own ?? ''}${unterminated ? '\n' : ''}${blockStart}\nNO_PROXY='${merged}'\nno_proxy='${merged}'\n${end}\n`
}

/** 按这一次直接连不连得上星芒改 `.env`，没变化不写盘；原来没有这份文件的，撤的时候删掉。 */
export async function syncCodexRelayDotenv(codexHome: string, direct: boolean, env: NodeJS.ProcessEnv): Promise<boolean> {
  const file = path.join(codexHome, '.env')
  const current = await readSafeUtf8File(file, label, maximumDotenvBytes)
  // 老记事本存的 GBK、UTF-16：按 UTF-8 读进来已经丢了原来的字节，再整份写回客户的中文就永久成了乱码。一个字节都不写。
  if (current !== null && /[\0\uFFFD]/.test(current)) throw new Error(`${label}不是 UTF-8 编码，未作修改`)
  const inherited = Object.entries(env).filter(([key]) => key.toUpperCase() === 'NO_PROXY').map(([, value]) => value)
  const next = buildCodexRelayDotenv(current, direct, inherited)
  if (next === current) return false
  if (next === null) {
    await removeSafeDataFile(file, label)
    return true
  }
  ensureSafeDataDirectory(codexHome, label)
  await writeAtomicSafeUtf8File(file, next, label)
  return true
}
