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
const blockEnd = '# 星芒AI管理工具 结束'

// 首页里的 Codex 对话连的是本机转发，靠环境里的 NO_PROXY 不走代理（native-chat/codex/launch-config.ts）。这份文件会
// 盖过那一个，所以本机地址也得写上。
const loopbackHosts = ['127.0.0.1', 'localhost', '::1']

// 值原样放进单引号里。带引号、换行、反斜杠这类能跑出引号外面的一律不写，宁可这次不加。
const plainNoProxyPattern = /^[\w.\-*:/[\]%, ]+$/

/** 去掉星芒加的那几行。开头那行后面找不到结尾的（客户删过一半）只认开头那一行，不往下吞客户的内容。 */
export function stripCodexRelayDotenv(content: string): string {
  const lines = content.split('\n')
  const kept: string[] = []
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].trimEnd() !== blockStart) {
      kept.push(lines[index])
      continue
    }
    const end = lines.findIndex((line, at) => at > index && at <= index + 3 && line.trimEnd() === blockEnd)
    if (end !== -1) index = end
  }
  return kept.join('\n')
}

/** 除了星芒加的那几行，里面没有别的内容。检查页据此不把它当成客户的额外设置。 */
export function codexDotenvIsOnlyRelayBlock(content: string): boolean {
  return content.includes(blockStart) && !stripCodexRelayDotenv(content).trim()
}

/** 改好以后的整份内容。inheritedNoProxy = 电脑里原来的 NO_PROXY：`.env` 会盖过它，得一起带上。 */
export function buildCodexRelayDotenv(
  current: string,
  direct: boolean,
  inheritedNoProxy: readonly (string | undefined)[] = [],
  hosts: readonly string[] = relayDirectHosts(),
): string {
  const own = stripCodexRelayDotenv(current)
  if (!direct || /^\s*(?:export\s+)?no_proxy\s*=/im.test(own)) return own
  const merged = mergeNoProxy(inheritedNoProxy, [...hosts, ...loopbackHosts])
  if (!plainNoProxyPattern.test(merged)) return own
  const lead = own && !own.endsWith('\n') ? `${own}\n` : own
  return `${lead}${blockStart}\nNO_PROXY='${merged}'\nno_proxy='${merged}'\n${blockEnd}\n`
}

/** 按这一次直接连不连得上星芒改 `.env`，没变化不写盘。只剩空内容、原来又全是星芒写的，就删掉这份文件。 */
export async function syncCodexRelayDotenv(codexHome: string, direct: boolean, env: NodeJS.ProcessEnv): Promise<boolean> {
  const file = path.join(codexHome, '.env')
  const current = await readSafeUtf8File(file, label, maximumDotenvBytes)
  const inherited = Object.entries(env).filter(([key]) => key.toUpperCase() === 'NO_PROXY').map(([, value]) => value)
  const next = buildCodexRelayDotenv(current ?? '', direct, inherited)
  if (next === (current ?? '')) return false
  if (!next && current !== null) {
    await removeSafeDataFile(file, label)
    return true
  }
  ensureSafeDataDirectory(codexHome, label)
  await writeAtomicSafeUtf8File(file, next, label)
  return true
}
