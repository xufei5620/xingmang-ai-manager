import type { UiAccountTicket } from '../bootstrap/ui-domains/types'
import type { DesktopOperator, DesktopTurnTools } from './operator'
import { desktopControlChoices } from './settings'
import { desktopToolServerName } from './tool-definitions'
import { startDesktopToolServer, type DesktopToolServerOptions } from './tool-server'

/**
 * 给对话服务用的那一头。每起一个命令行工具进程开一份，写进它这一次的启动参数，不写客户的全局配置；
 * 每一轮开始时说一声，结束时说一声。
 */

/** 这一轮是怎么来的。只有客户在主窗口里亲手发的才行，自动任务、手机遥控、别的软件转来的都不行。 */
export type DesktopTurnOrigin = 'main-window' | 'automation' | 'remote' | 'other'

export interface DesktopChatAccess {
  readonly url: string
  readonly token: string
  /** 给 false 是这一轮不许用：来路不对，没开，没登录。这时工具还在，叫了都回“不能用”。 */
  beginTurn(turn: { readonly turnId: string, readonly origin: DesktopTurnOrigin }): boolean
  endTurn(outcome: 'finished' | 'stopped'): void
  close(): Promise<void>
}

export interface DesktopChatAccessParts extends Pick<DesktopToolServerOptions, 'platform' | 'version' | 'log'> {
  readonly operator: Pick<DesktopOperator, 'openTurn'>
  isOn(): boolean
  captureAccount(): UiAccountTicket | null
}

export async function openDesktopChatAccess(parts: DesktopChatAccessParts, conversation: { readonly conversationId: string, readonly providerName: string }): Promise<DesktopChatAccess> {
  let tools: DesktopTurnTools | null = null
  const server = await startDesktopToolServer({
    platform: parts.platform,
    version: parts.version,
    log: parts.log,
    call: (name, input, signal) => tools?.call(name, input, signal) ?? null,
  })

  function endTurn(outcome: 'finished' | 'stopped'): void {
    tools?.end(outcome)
    tools = null
  }

  return {
    url: server.url,
    token: server.token,
    beginTurn({ turnId, origin }) {
      // 上一轮没说结束就来了新的一轮，当成停了：不能让它接着手里的窗口做。
      endTurn('stopped')
      const account = origin === 'main-window' && parts.isOn() ? parts.captureAccount() : null
      if (!account) return false
      tools = parts.operator.openTurn({ ...conversation, turnId, isCurrent: () => account.isCurrent() })
      return true
    },
    endTurn,
    async close() {
      endTurn('stopped')
      await server.close()
    },
  }
}

/** 每个工具最多等多久：要留出客户 10 分钟的回答时间。 */
const toolTimeoutSeconds = 900
export const desktopCodexTokenVariable = 'XINGMANG_DESKTOP_TOKEN'

export interface ClaudeDesktopLaunch {
  /** 写进一个只有本人能读的临时文件，用 `--mcp-config` 指过去，保留 `--strict-mcp-config`，进程退出就删。 */
  readonly mcpConfig: Readonly<Record<string, unknown>>
  /** 加进临时设置文件的 `permissions.allow`：客户点头在操作条上，不用每一步再弹一次。 */
  readonly allowedTools: readonly string[]
  /**
   * 加进 `permissions.deny`，同时用 `--disallowedTools` 拿掉：屏幕上的一句话能让 AI 把看到的内容搜出去、
   * 写进网址里带出去。
   */
  readonly deniedTools: readonly string[]
  /** 加进临时设置文件的 `env`。 */
  readonly env: Readonly<Record<string, string>>
  readonly args: readonly string[]
}

export function buildClaudeDesktopLaunch({ url, token }: Pick<DesktopChatAccess, 'url' | 'token'>): ClaudeDesktopLaunch {
  return {
    mcpConfig: { mcpServers: { [desktopToolServerName]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } },
    allowedTools: [`mcp__${desktopToolServerName}`],
    deniedTools: ['WebSearch', 'WebFetch'],
    env: { MCP_TOOL_TIMEOUT: String(toolTimeoutSeconds * 1_000) },
    args: desktopControlChoices.keepConversationRecords ? [] : ['--no-session-persistence'],
  }
}

export interface CodexDesktopLaunch {
  /** 一个一个用 `-c` 传。口令不在里面，命令行参数别的程序看得到。 */
  readonly overrides: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

export function buildCodexDesktopLaunch({ url, token }: Pick<DesktopChatAccess, 'url' | 'token'>, toolNames: readonly string[]): CodexDesktopLaunch {
  const server = `mcp_servers.${desktopToolServerName}`
  return {
    overrides: [
      // 同上，不让它把看到的内容带出去。客户配置里多半写着 "live"，这里盖过去。
      'web_search="disabled"',
      `${server}.url=${JSON.stringify(url)}`,
      `${server}.bearer_token_env_var=${JSON.stringify(desktopCodexTokenVariable)}`,
      `${server}.tool_timeout_sec=${toolTimeoutSeconds}`,
      ...toolNames.map((name) => `${server}.tools.${name}.approval_mode="approve"`),
    ],
    env: { [desktopCodexTokenVariable]: token },
  }
}
