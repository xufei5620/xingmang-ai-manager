// MCP、插件市场、Skill 导入和各工具扩展操作的入参。
import { isActiveProviderId } from '../../catalog'
import type { AddMarketplaceInput, AddMcpInput, ImportSkillInput } from '../../codex-extensions'
import { isRecord } from '../../input-guards'
import { mcpHttpHeaderEntries } from '../../mcp-http-headers'
import type { ProviderExtensionMutation } from '../../provider-extensions'
import type { McpCopyInput } from '../../ipc-contract'
import { optionalString, requiredString, stringArray } from './common'

function replacementRequest(value: Record<string, unknown>): { replace?: boolean } {
  if (value.replace !== undefined && typeof value.replace !== 'boolean') throw new Error('替换连接的选项格式错误')
  return value.replace ? { replace: true } : {}
}

export function parseMcpInput(value: unknown): AddMcpInput {
  if (!isRecord(value)) throw new Error('MCP 配置格式错误')
  const name = requiredString(value.name, 'MCP 名称', 128)
  if (value.type === 'stdio') {
    const envValue = value.env
    if (envValue !== undefined && !isRecord(envValue)) throw new Error('MCP 环境变量格式错误')
    const envEntries = Object.entries(envValue ?? {})
    if (envEntries.length > 128) throw new Error('MCP 环境变量数量过多')
    const env: Record<string, string> = {}
    for (const [key, entry] of envEntries) {
      if (typeof entry !== 'string' || entry.length > 4_096) throw new Error('MCP 环境变量格式错误')
      env[requiredString(key, '环境变量名', 128)] = entry
    }
    return {
      type: 'stdio',
      ...replacementRequest(value),
      name,
      command: requiredString(value.command, 'MCP 命令'),
      args: mcpArguments(value.args),
      env,
    }
  }
  if (value.type !== 'http') throw new Error('MCP 类型错误')
  const headers = parseMcpHeaders(value.headers)
  return {
    type: 'http',
    ...replacementRequest(value),
    name,
    url: requiredString(value.url, 'MCP 地址'),
    bearerTokenEnvVar: optionalString(value.bearerTokenEnvVar, 'Bearer Token 环境变量名', 128),
    oauthClientId: optionalString(value.oauthClientId, 'OAuth Client ID'),
    oauthResource: optionalString(value.oauthResource, 'OAuth Resource'),
    ...(headers ? { headers } : {}),
  }
}

// 附加参数照提供方说明原样交给工具：有的说明里就带 "" 占位，首尾空格也是参数的一部分，所以不去空格、不拒空串
// （表单 F10-a，附加设置的值本来也是原样收的）。查的跟下游 provider-extensions.ts 拼命令时一样：类型、条数、
// 长度、NUL。参数不经 shell（I1），且排在命令行的 `--` 后面，空串和空格当不成开关。
function mcpArguments(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 128) throw new Error('MCP 参数格式错误')
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.length > 4_096 || entry.includes('\0')) throw new Error('MCP 参数格式错误')
    return entry
  })
}

// 缺省或一条都没有时不带这个字段，下游照旧（不带请求头）。
function parseMcpHeaders(value: unknown): Record<string, string> | undefined {
  const entries = mcpHttpHeaderEntries(value)
  return entries.length ? Object.fromEntries(entries) : undefined
}

export function parseMarketplaceInput(value: unknown): AddMarketplaceInput {
  if (!isRecord(value)) throw new Error('市场配置格式错误')
  return {
    source: requiredString(value.source, '市场来源'),
    ref: optionalString(value.ref, 'Git Ref', 256),
    sparse: stringArray(value.sparse, 'Sparse 路径'),
  }
}

export function parseSkillInput(value: unknown): ImportSkillInput {
  if (!isRecord(value)) throw new Error('Skill 导入格式错误')
  if (value.scope !== undefined && value.scope !== 'user' && value.scope !== 'repo') {
    throw new Error('Skill 范围格式错误')
  }
  return {
    sourcePath: requiredString(value.sourcePath, 'Skill 路径', 32_767),
    scope: value.scope,
  }
}

export function parseMcpCopyInput(value: unknown): McpCopyInput {
  if (!isRecord(value) || !isActiveProviderId(value.from) || !isActiveProviderId(value.to)) throw new Error('外接工具格式错误')
  if (value.from === value.to) throw new Error('外接工具格式错误')
  return { from: value.from, to: value.to, name: requiredString(value.name, 'MCP 名称', 128) }
}

export function parseProviderExtensionMutation(value: unknown): ProviderExtensionMutation {
  if (!isRecord(value) || !isActiveProviderId(value.provider)) {
    throw new Error('扩展操作格式错误')
  }
  const kind = String(value.kind)
  if (!['mcp', 'skill', 'plugin'].includes(kind)) {
    throw new Error('扩展类型错误')
  }
  const action = String(value.action)
  if (!['install', 'uninstall', 'enable', 'disable', 'update'].includes(action)) {
    throw new Error('扩展操作类型错误')
  }
  const scope = value.scope === undefined ? undefined : String(value.scope)
  if (scope !== undefined && !['user', 'project', 'local', 'workspace'].includes(scope)) {
    throw new Error('扩展范围错误')
  }
  // Only a literal true counts as the user's answer; "true" or 1 must not slip a --trust in.
  if (value.trust !== undefined && typeof value.trust !== 'boolean') {
    throw new Error('扩展操作格式错误')
  }

  let mcp: ProviderExtensionMutation['mcp']
  if (value.mcp !== undefined) {
    if (!isRecord(value.mcp)) throw new Error('MCP 安装配置格式错误')
    const supplied = value.mcp
    const advanced = ['bearerTokenEnvVar', 'bearer_token_env_var', 'oauthClientId', 'oauth_client_id',
      'oauthResource', 'oauth_resource', 'env_http_headers', 'envHttpHeaders', 'oauth', 'oauthClientSecret', 'oauth_client_secret']
    if (advanced.some((key) => Object.hasOwn(supplied, key))) {
      throw new Error('该工具无法保留此认证设置，请分开添加。')
    }
    if (value.mcp.type === 'http') {
      const headers = parseMcpHeaders(value.mcp.headers)
      mcp = {
        type: 'http',
        url: requiredString(value.mcp.url, 'MCP 地址'),
        ...(headers ? { headers } : {}),
      }
    } else if (value.mcp.type === 'stdio') {
      const envValue = value.mcp.env
      if (envValue !== undefined && !isRecord(envValue)) throw new Error('MCP 环境变量格式错误')
      const envEntries = Object.entries(envValue ?? {})
      if (envEntries.length > 128) throw new Error('MCP 环境变量数量过多')
      const env: Record<string, string> = {}
      for (const [key, entry] of envEntries) {
        if (typeof entry !== 'string' || entry.length > 4_096) throw new Error('MCP 环境变量格式错误')
        env[requiredString(key, '环境变量名', 128)] = entry
      }
      mcp = {
        type: 'stdio',
        command: requiredString(value.mcp.command, 'MCP 命令'),
        args: mcpArguments(value.mcp.args),
        env,
      }
    } else {
      throw new Error('MCP 安装配置类型错误')
    }
  }

  return {
    provider: value.provider,
    kind: kind as ProviderExtensionMutation['kind'],
    action: action as ProviderExtensionMutation['action'],
    id: optionalString(value.id, '扩展 ID', 512),
    source: optionalString(value.source, '扩展来源'),
    scope: scope as ProviderExtensionMutation['scope'],
    mcp,
    ...replacementRequest(value),
    ...(value.trust === true ? { trust: true } : {}),
  }
}
