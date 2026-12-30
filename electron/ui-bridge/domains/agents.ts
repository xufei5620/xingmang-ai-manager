import { AGENT_TOOL_IDS, CONVERSATION_TOOL_IDS, type AgentsDomainService, type AgentSetSourceInput, type AgentToolId } from '../core/agents-contract'
import { fail, requireIdentifier, requireNonEmptyString, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

const toolIds = new Set<unknown>(AGENT_TOOL_IDS)
const conversationTools = new Set<unknown>(CONVERSATION_TOOL_IDS)

function isToolId(value: unknown): value is AgentToolId {
  return toolIds.has(value)
}

function requireToolId(value: unknown): AgentToolId {
  if (!isToolId(value)) fail('未知的工具')
  return value
}

function requireSource(value: unknown): AgentSetSourceInput['source'] {
  if (value !== 'account' && value !== 'official') fail('未知的账号来源')
  return value
}

function toolInput(value: unknown): { toolId: AgentToolId } {
  return { toolId: requireToolId(requirePlainObject(value, ['toolId'], '工具操作').toolId) }
}

const toolAction = { log: 'normal', input: toolInput } as const

function uninstallInput(value: unknown) {
  const input = requirePlainObject(value, ['toolId', 'targetId'], '卸载请求')
  const toolId = requireToolId(input.toolId)
  if (!('targetId' in input)) return { toolId }
  const { targetId } = input
  if (typeof targetId !== 'string' || !/^[0-9a-f]{64}$/.test(targetId)) fail('卸载目标无效，请重新检测')
  return { toolId, targetId }
}

export const agentsDomain = defineUiDomain<AgentsDomainService>()({
  id: 'agents',
  events: 'account',
  methods: {
    getSnapshot: { log: 'quiet-success', input: 'none' },
    recheck: { log: 'normal', input: value => value === undefined ? undefined : toolInput(value) },
    switchImageSkillAccount: { log: 'normal', input: 'none' },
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
    update: {
      log: 'normal',
      input(value) {
        const input = uninstallInput(value)
        if (input.targetId && input.toolId !== 'claude') fail('该工具更新时不需要卸载')
        return input
      },
    },
    reinstall: toolAction,
    uninstall: { log: 'normal', input: uninstallInput },
    launch: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['toolId', 'conversationId'], '打开工具')
        const toolId = requireToolId(input.toolId)
        if (!('conversationId' in input)) return { toolId }
        if (!conversationTools.has(toolId)) fail('该工具不支持从对话打开')
        return { toolId, conversationId: requireIdentifier(input.conversationId, '对话标识') }
      },
    },
    setSource: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['toolId', 'source', 'onlyIfAnotherAccount'], '账号来源')
        const toolId = requireToolId(input.toolId)
        const source = requireSource(input.source)
        if (!('onlyIfAnotherAccount' in input)) return { toolId, source }
        if (input.onlyIfAnotherAccount !== true || source !== 'account') fail('未知的账号切换方式')
        return { toolId, source, onlyIfAnotherAccount: true as const }
      },
    },
    saveOwnKey: {
      // 明文只在这条通道里进来（AGENTS.md I3 的登记）。成功不记，失败只记错误码。
      log: 'secret',
      input(value) {
        const input = requirePlainObject(value, ['toolId', 'ownApiKey'], '密钥')
        return { toolId: requireToolId(input.toolId), ownApiKey: requireNonEmptyString(input.ownApiKey, '密钥', 4_096) }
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
