import { AGENT_TOOL_IDS, type AgentsDomainService, type AgentSourceId, type AgentToolId } from '../core/agents-contract'
import { fail, requireNonEmptyString, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

const toolIds = new Set<unknown>(AGENT_TOOL_IDS)

function isToolId(value: unknown): value is AgentToolId {
  return toolIds.has(value)
}

function requireToolId(value: unknown): AgentToolId {
  if (!isToolId(value)) fail('未知的工具')
  return value
}

function requireSource(value: unknown): AgentSourceId {
  if (value !== 'account' && value !== 'official') fail('未知的账号来源')
  return value
}

function toolInput(value: unknown): { toolId: AgentToolId } {
  return { toolId: requireToolId(requirePlainObject(value, ['toolId'], '工具操作').toolId) }
}

const toolAction = { log: 'normal', input: toolInput } as const

export const agentsDomain = defineUiDomain<AgentsDomainService>()({
  id: 'agents',
  events: 'account',
  methods: {
    getSnapshot: { log: 'quiet-success', input: 'none' },
    recheck: { log: 'normal', input: 'none' },
    install: {
      log: 'normal',
      input(value) {
        const { toolIds: requested } = requirePlainObject(value, ['toolIds'], '安装请求')
        if (!Array.isArray(requested) || requested.length === 0 || requested.length > AGENT_TOOL_IDS.length) fail('安装请求格式错误')
        const parsed = requested.map(requireToolId)
        if (new Set(parsed).size !== parsed.length) fail('安装请求里有重复的工具')
        return { toolIds: parsed }
      },
    },
    cancelInstall: toolAction,
    update: toolAction,
    reinstall: toolAction,
    uninstall: toolAction,
    launch: toolAction,
    setSource: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['toolId', 'source'], '账号来源')
        return { toolId: requireToolId(input.toolId), source: requireSource(input.source) }
      },
    },
    listModels: { log: 'quiet-success', input: toolInput },
    setModel: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['toolId', 'modelId'], '默认模型')
        return { toolId: requireToolId(input.toolId), modelId: requireNonEmptyString(input.modelId, '模型', 256) }
      },
    },
    openLocation: toolAction,
  },
})
