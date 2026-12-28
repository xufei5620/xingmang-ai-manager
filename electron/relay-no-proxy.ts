/**
 * 客户自己开着 VPN、代理软件时，让从星芒打开的工具直接连星芒，不经过它。
 *
 * 照教程设过 `HTTPS_PROXY=http://127.0.0.1:7890` 的电脑上，Claude Code、Codex、Grok 都认这一条。代理软件没开的
 * 那种早就处理了（stale-proxy-environment.ts）；开着、却不转发星芒（规则挡了、节点连不上国内）的那种没人管：星芒
 * 自己的请求会改走直连（proxy-bypass.ts），登录、对话都正常，从这里打开的工具却一直重连到报错。2026-12-28 拿三家
 * 推荐版本对着一个只回 502 的代理真跑过：都连不上；NO_PROXY 里写上星芒的地址就都好了，客户原来写的照旧算数。
 *
 * 大多数 VPN 软件不设环境变量，改的是系统设置里的代理。Claude Code、Grok 不看它；Codex 在长连接关着的时候看
 * （非 GPT 型号都是），所以系统设置里开着代理也算。
 *
 * 只加星芒自己的几个地址，别的照旧走客户的代理。直接连不上星芒的电脑（公司网络只许走代理）什么都不加。
 */
import { relayDirectHosts } from './relay-sites'
import { staleProxyVariableNames } from './stale-proxy-environment'

/** 打开工具时最多为这一问等这么久；直接连得上时一般一两百毫秒。没问出来就照旧，不加。 */
export const relayDirectProbeTimeoutMs = 2_500

/** 这份环境里有没有代理。环境和系统设置里都没有，就不用问直接连不连得上，打开照旧一点不慢。 */
export function environmentHasProxy(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(([key, value]) => (
    Boolean(value?.trim()) && staleProxyVariableNames.some((name) => name === key.toUpperCase())
  ))
}

/** 几份 NO_PROXY 合成一份：原来的在前、星芒的在后，去掉重复的。 */
export function mergeNoProxy(existing: readonly (string | undefined)[], hosts: readonly string[]): string {
  const entries = existing.flatMap((value) => value?.split(',') ?? []).map((entry) => entry.trim()).filter(Boolean)
  return [...new Set([...entries, ...hosts])].join(',')
}

/**
 * 把星芒的地址接在客户原来的 NO_PROXY 后面。大小写两种写法各家工具认的不一样，内容合到一起、两个都给；
 * Windows 上不分大小写，只留一个。
 */
export function withRelayNoProxy(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  hosts: readonly string[] = relayDirectHosts(),
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  const existing: (string | undefined)[] = []
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'NO_PROXY') existing.push(value)
    else result[key] = value
  }
  const merged = mergeNoProxy(existing, hosts)
  result.NO_PROXY = merged
  if (platform !== 'win32') result.no_proxy = merged
  return result
}
