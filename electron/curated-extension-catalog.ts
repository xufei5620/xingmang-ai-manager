import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isActiveProviderId, type ActiveProviderId } from './catalog'
import { isRecord } from './input-guards'
import type { ProviderMcpInstallConfiguration } from './provider-extensions'

// 随包的推荐清单（bundled-catalog/curated-extensions.json）。每一条都逐个核实过官方来源、登录方式和装法，
// 核实不了的不进清单，见 docs/CURATED-EXTENSIONS.md。1.0 界面只传编号，装什么、跑什么命令由主进程从这里取。
export const curatedCatalogRelativePath = ['bundled-catalog', 'curated-extensions.json'] as const
const maximumCatalogBytes = 256 * 1024
/** 应用只会登记这一个官方市场（provider-extensions.ts）；清单里写别的，整条不要。 */
const officialMarketplace = 'claude-plugins-official'

export type CuratedInstallPlan =
  | { readonly type: 'mcp'; readonly mcp: ProviderMcpInstallConfiguration }
  | { readonly type: 'plugin'; readonly source: string }

export interface CuratedCatalogItem {
  readonly id: string
  readonly kind: 'mcp' | 'plugin'
  readonly name: string
  readonly summary: string
  readonly publisher: string
  readonly providers: readonly ActiveProviderId[]
  readonly plan: CuratedInstallPlan
  /** 装的时候要客户选一个文件夹，填进 `{{directory}}`。 */
  readonly needsFolder: boolean
  readonly requiresAccount: boolean
  readonly riskNote: string
  readonly note: string | null
}

function text(value: unknown, maximum = 1_000): string | null {
  return typeof value === 'string' && value.trim() && value.length <= maximum ? value : null
}

function parsePlan(value: unknown): CuratedInstallPlan | null {
  if (!isRecord(value)) return null
  if (value.type === 'plugin') {
    // 插件名原样拼进命令参数，只许这几种字符，开关和路径都挤不进来。
    const plugin = text(value.plugin, 100)
    return plugin && /^[a-z0-9][a-z0-9-]*$/.test(plugin) && value.marketplace === officialMarketplace
      ? { type: 'plugin', source: `${plugin}@${officialMarketplace}` } : null
  }
  if (value.type === 'http') {
    const url = text(value.url)
    return url && url.startsWith('https://') ? { type: 'mcp', mcp: { type: 'http', url } } : null
  }
  if (value.type !== 'stdio') return null
  const command = text(value.command, 100)
  if (!command || !Array.isArray(value.args) || !value.args.every((entry) => typeof entry === 'string') || !isRecord(value.env)) return null
  const env = Object.entries(value.env)
  if (!env.every((entry): entry is [string, string] => /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[0]) && typeof entry[1] === 'string')) return null
  return { type: 'mcp', mcp: { type: 'stdio', command, args: [...value.args], env: Object.fromEntries(env) } }
}

/** 一条不合格只丢这一条：清单坏了不该让客户看不到自己已经装了什么。 */
export function parseCuratedCatalog(raw: unknown): CuratedCatalogItem[] {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return []
  return raw.items.flatMap((entry): CuratedCatalogItem[] => {
    if (!isRecord(entry)) return []
    const id = text(entry.id, 64)
    const name = text(entry.name, 100)
    const summary = text(entry.summary)
    const publisher = text(entry.publisher, 100)
    const riskNote = text(entry.riskNote)
    const plan = parsePlan(entry.install)
    const providers = Array.isArray(entry.providers) ? entry.providers.filter(isActiveProviderId) : []
    const inputs = Array.isArray(entry.inputs) ? entry.inputs : null
    if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id) || !name || !summary || !publisher || !riskNote || !plan
      || !text(entry.verifiedAt, 20) || providers.length === 0 || providers.length !== (entry.providers as unknown[]).length
      || typeof entry.requiresAccount !== 'boolean' || (entry.note !== null && text(entry.note) === null)
      || (plan.type === 'plugin') !== (entry.kind === 'plugin') || (plan.type === 'mcp') !== (entry.kind === 'mcp')
      // 界面只会选文件夹，要填别的东西的这里还装不了。
      || !inputs || inputs.length > 1 || inputs.some((input) => !isRecord(input) || input.key !== 'directory')) return []
    return [{
      id, kind: plan.type, name, summary, publisher, providers, plan, needsFolder: inputs.length > 0,
      requiresAccount: entry.requiresAccount, riskNote, note: text(entry.note),
    }]
  })
}

export async function readBundledCuratedCatalog(appPath: string): Promise<CuratedCatalogItem[]> {
  const bytes = await readFile(path.join(path.resolve(appPath), ...curatedCatalogRelativePath))
  if (bytes.byteLength > maximumCatalogBytes) throw new Error('推荐清单过大')
  return parseCuratedCatalog(JSON.parse(bytes.toString('utf8')))
}

/** 把选好的文件夹填进去。还剩没填的占位符就抛：写进去是一条起不来的连接，工具只会静静失败。 */
export function buildCuratedMcp(mcp: ProviderMcpInstallConfiguration, directory: string | null): ProviderMcpInstallConfiguration {
  if (mcp.type === 'http') return mcp
  const fill = (value: string) => value.replaceAll('{{directory}}', (blank) => directory ?? blank)
  const args = (mcp.args ?? []).map(fill)
  const env = Object.fromEntries(Object.entries(mcp.env ?? {}).map(([name, value]) => [name, fill(value)]))
  if ([...args, ...Object.values(env)].some((value) => /\{\{[A-Za-z]/.test(value))) throw new Error('还没有选择文件夹')
  return { ...mcp, args, env }
}
