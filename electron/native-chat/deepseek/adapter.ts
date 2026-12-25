import type { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redactDiagnosticText } from '../../diagnostics-redaction'
import { redactSecretShapes } from '../../redaction-patterns'
import { extractRelayErrorDetail } from '../../relay-quota-failure'
import type { WindowsCliExecutionMode } from '../../windows-elevation'
import { normalizeNativeChatTokenUsage } from '../options'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  type ChatInteractionMode,
  type ChatInteractionModeSupport,
  type ChatPermissionMode,
  type NativeChatAdapterEvent,
  type NativeChatAdapterOpenOrResumeSessionInput,
  type NativeChatAdapterSendMessageInput,
  type NativeChatAdapterSendMessageResult,
  type NativeChatCloseOptions,
  type NativeChatCloseResult,
  type NativeChatEffortOption,
  type NativeChatModelOption,
  type NativeChatPermissionBoundaryEntry,
  type NativeChatProviderAdapter,
  type NativeChatProviderOptions,
  type NativeChatReadOptionsInput,
  type NativeChatRespondApprovalInput,
  type NativeChatRespondApprovalResult,
  type NativeChatSessionHandle,
  type NativeChatStopTurnInput,
  type NativeChatStopTurnResult,
  type NativeChatTokenUsage,
  type UiUnsubscribe,
} from '../types'
import {
  AcpJsonRpcError,
  dshWireEffortToNormalized,
  dshWireModelToDisplayId,
  flattenAcpSelectChoices,
  normalizedEffortToDshWire,
  parseDshModelTuple,
  resolveDshWireModelValue,
  spawnDeepSeekAcpClient,
  type AcpConfigOption,
  type AcpModesState,
  type AcpModelsState,
  type AcpPermissionOptionWire,
  type AcpRequestPermissionParams,
  type AcpSelectConfigOption,
  type DeepSeekAcpClient,
} from './acp-client'
import {
  startDeepSeekLoopbackGateway,
  type DeepSeekLoopbackGateway,
  type DeepSeekLoopbackUpstreamError,
  type DeepSeekLoopbackUpstreamTarget,
} from './loopback-gateway'
import {
  buildDeepSeekAcpEnvironment,
  writeDeepSeekSessionPatchFile,
  type DeepSeekPatchHandle,
  type DeepSeekPatchModelSpec,
} from './patch-config'

const DEFAULT_INIT_TIMEOUT_MS = 15_000
const DEFAULT_STOP_TIMEOUT_MS = 3_000
const DEFAULT_CLOSE_GRACE_MS = 1_000
const MAX_PROBED_MODELS = 16

/**
 * 与 docs/1.0/m1-02-permission-boundaries.md 严格对齐的 DeepSeek Harness 权限边界说明：
 * 全部可用权限档位诚实标注 readScope 为 'unconstrained-machine' 并附带「可能读到这台电脑上的其他文件」警示；
 * 未实证普通写文件、跑命令与客户自装 MCP 均先询问前，绝不谎报支持 'ask'（「每次询问」）。
 */
export const DEEPSEEK_PERMISSION_BOUNDARIES: readonly NativeChatPermissionBoundaryEntry[] = Object.freeze([
  {
    mode: 'accept-edits',
    readScope: 'unconstrained-machine',
    readScopeDescription: '无目录沙箱读隔离，AI 可读取当前电脑上的其他目录与文件',
    writeScope: 'workspace-only',
    writeScopeDescription: '对应 DSH workspace-write：项目目录内写入不弹窗，越界或高风险操作仍受限或询问',
    evidenceRef: 'docs/1.0/m1-02-permission-boundaries.md#deepseek-harness-workspace-write',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
  {
    mode: 'full-access',
    readScope: 'unconstrained-machine',
    readScopeDescription: '对应 DSH danger-full-access：不受项目目录边界限制，可读取整台电脑文件',
    writeScope: 'unconstrained-machine',
    writeScopeDescription: '对应 DSH danger-full-access：不受项目目录边界限制，可直接写入文件、执行命令与调用工具',
    evidenceRef: 'docs/1.0/m1-02-permission-boundaries.md#deepseek-harness-danger-full-access',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
])

export interface DeepSeekModelDefinition {
  readonly id: string
  readonly displayName?: string
  readonly supportsImages?: boolean
  readonly contextWindowTokens?: number | null
}

export type DeepSeekUpstreamResolution = DeepSeekLoopbackUpstreamTarget

export interface DeepSeekDirectoryResolution {
  readonly dshHome: string
  readonly sessionsDirectory: string
  readonly patchDirectory?: string
  readonly probeTempRoot?: string
}

export interface DeepSeekRuntimeLaunchSpec {
  readonly executable?: string
  readonly args?: readonly string[]
  readonly nodeExecutable?: string
  readonly entrypoint?: string
  readonly providerId?: string
  readonly models?: readonly (string | DeepSeekModelDefinition)[]
  readonly defaultModelId?: string | null
  readonly windowsExecutionMode?: WindowsCliExecutionMode
  readonly trustedOnly?: boolean
  readonly baseEnv?: NodeJS.ProcessEnv
}

export interface DeepSeekNativeChatAdapterDeps {
  readonly launchRuntime: (input: {
    readonly purpose: 'read-options' | 'session'
    readonly projectFolder?: string
    readonly nativeSessionId?: string | null
    readonly signal?: AbortSignal
  }) => Promise<DeepSeekRuntimeLaunchSpec>
  readonly resolveUpstream: (input: {
    readonly purpose: 'read-options' | 'session' | 'request'
    readonly nativeSessionId?: string
    readonly modelId?: string | null
    readonly signal?: AbortSignal
  }) => Promise<DeepSeekUpstreamResolution>
  readonly resolveDirectory: (input: {
    readonly purpose: 'read-options' | 'session'
    readonly nativeSessionId?: string | null
  }) => Promise<DeepSeekDirectoryResolution>
  readonly spawnProcess?: typeof spawn
  readonly resolveWindowsSystemExecutable?: (fileName: string) => string
  readonly signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
  readonly userHome?: string
  readonly getSensitiveValues?: () => readonly string[]
  readonly verifiedAskSupported?: boolean
  readonly rpcTimeoutMs?: number
  readonly stopTimeoutMs?: number
  readonly closeGraceMs?: number
  readonly upstreamRequestTimeoutMs?: number
  readonly allowLoopbackUpstream?: boolean
}

interface PendingApprovalEntry {
  readonly approvalId: string
  readonly rpcId: string | number
  readonly allowOnceOption: AcpPermissionOptionWire | null
  readonly rejectOnceOption: AcpPermissionOptionWire | null
}

interface TrackedToolCall {
  actionType: string
  title: string
  toolName?: string
  started: boolean
  completed: boolean
}

interface ActiveTurnState {
  readonly turnId: string
  readonly requestId: string
  stopped: boolean
  settled: boolean
  readonly toolCalls: Map<string, TrackedToolCall>
  readonly pendingApprovals: Map<string, PendingApprovalEntry>
  readonly promptPromise: Promise<void>
}

interface ActiveDeepSeekSession {
  readonly nativeSessionId: string
  readonly acpSessionId: string
  readonly projectFolder: string
  modelId: string | null
  reasoningEffort: string | null
  permissionMode: ChatPermissionMode
  interactionMode: ChatInteractionMode | null
  readonly acpClient: DeepSeekAcpClient
  readonly gateway: DeepSeekLoopbackGateway
  readonly patchHandle: DeepSeekPatchHandle
  activeTurn: ActiveTurnState | null
  closing: boolean
  disconnected: boolean
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeModelDefs(
  rawModels: readonly (string | DeepSeekModelDefinition)[] | undefined,
): DeepSeekPatchModelSpec[] {
  if (!rawModels || rawModels.length === 0) return []
  return rawModels.map((item) =>
    typeof item === 'string'
      ? { id: item }
      : {
          id: item.id,
          ...(item.displayName ? { displayName: item.displayName } : {}),
          ...(item.supportsImages !== undefined ? { supportsImages: item.supportsImages } : {}),
        },
  )
}

function isSelectOption(option: AcpConfigOption): option is AcpSelectConfigOption {
  return option.type === 'select'
}

function findModelConfigOption(configOptions: readonly AcpConfigOption[]): AcpSelectConfigOption | null {
  return (
    configOptions.find((o): o is AcpSelectConfigOption => isSelectOption(o) && o.category === 'model')
    ?? configOptions.find((o): o is AcpSelectConfigOption => isSelectOption(o) && o.id === 'model')
    ?? null
  )
}

function findEffortConfigOption(configOptions: readonly AcpConfigOption[]): AcpSelectConfigOption | null {
  return (
    configOptions.find((o): o is AcpSelectConfigOption => isSelectOption(o) && o.category === 'thought_level')
    ?? configOptions.find((o): o is AcpSelectConfigOption => isSelectOption(o) && o.id === 'reasoning_effort')
    ?? null
  )
}

const PERMISSION_OPTION_IDS = new Set([
  'permission_mode',
  'permissionMode',
  'permissions',
  'approval_policy',
  'approval_mode',
])

const PERMISSION_WIRE_VALUES = new Set([
  'read-only',
  'workspace-write',
  'danger-full-access',
  'accept-edits',
  'full-access',
])

function findPermissionConfigOption(configOptions: readonly AcpConfigOption[]): AcpSelectConfigOption | null {
  const byCategoryOrId = configOptions.find(
    (o): o is AcpSelectConfigOption =>
      isSelectOption(o) && (o.category === 'permission' || PERMISSION_OPTION_IDS.has(o.id)),
  )
  if (byCategoryOrId) return byCategoryOrId

  return configOptions.find((o): o is AcpSelectConfigOption => {
    if (!isSelectOption(o)) return false
    if (o.category !== 'mode' && o.id !== 'mode') return false
    const values = flattenAcpSelectChoices(o.options).map((c) => c.value)
    return values.some((v) => PERMISSION_WIRE_VALUES.has(v))
  }) ?? null
}

function findInteractionModeConfigOption(
  configOptions: readonly AcpConfigOption[],
  permissionOption: AcpSelectConfigOption | null,
): AcpSelectConfigOption | null {
  return (
    configOptions.find(
      (o): o is AcpSelectConfigOption =>
        isSelectOption(o)
        && o !== permissionOption
        && (o.category === 'mode' || o.id === 'mode' || o.id === 'interaction_mode'),
    ) ?? null
  )
}

function mapWirePermissionToChatMode(
  wireValue: string,
  verifiedAskSupported: boolean,
): ChatPermissionMode | null {
  switch (wireValue) {
    case 'workspace-write':
    case 'accept-edits':
      return 'accept-edits'
    case 'danger-full-access':
    case 'full-access':
      return 'full-access'
    case 'ask':
      return verifiedAskSupported ? 'ask' : null
    default:
      return null
  }
}

function resolveWirePermissionForChatMode(
  mode: ChatPermissionMode,
  permissionOption: AcpSelectConfigOption,
): string | null {
  const values = flattenAcpSelectChoices(permissionOption.options).map((c) => c.value)
  if (mode === 'accept-edits') {
    if (values.includes('workspace-write')) return 'workspace-write'
    if (values.includes('accept-edits')) return 'accept-edits'
  }
  if (mode === 'full-access') {
    if (values.includes('danger-full-access')) return 'danger-full-access'
    if (values.includes('full-access')) return 'full-access'
  }
  if (mode === 'ask' && values.includes('ask')) {
    return 'ask'
  }
  return null
}

function extractEffortsFromConfigOptions(configOptions: readonly AcpConfigOption[]): {
  readonly supportsReasoningEffort: boolean
  readonly reasoningEfforts: readonly NativeChatEffortOption[] | null
  readonly defaultReasoningEffort: string | null
} {
  const effortOpt = findEffortConfigOption(configOptions)
  if (!effortOpt) {
    return {
      supportsReasoningEffort: false,
      reasoningEfforts: null,
      defaultReasoningEffort: null,
    }
  }
  const flat = flattenAcpSelectChoices(effortOpt.options)
  if (flat.length === 0) {
    return {
      supportsReasoningEffort: false,
      reasoningEfforts: null,
      defaultReasoningEffort: null,
    }
  }
  const seen = new Set<string>()
  const options: NativeChatEffortOption[] = []
  const normalizedDefault = dshWireEffortToNormalized(effortOpt.currentValue)
  for (const choice of flat) {
    const id = dshWireEffortToNormalized(choice.value)
    if (!id || seen.has(id)) continue
    seen.add(id)
    options.push({
      id,
      displayName: choice.name.trim() || (choice.value === '' ? '默认' : id),
      ...(id === normalizedDefault ? { isDefault: true } : {}),
    })
  }
  return {
    supportsReasoningEffort: options.length > 0,
    reasoningEfforts: options.length > 0 ? options : null,
    defaultReasoningEffort: options.some((o) => o.id === normalizedDefault) ? normalizedDefault : null,
  }
}

function extractPositiveContextWindow(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function extractToolOutput(update: Record<string, unknown>): unknown {
  if (Array.isArray(update.content)) {
    const textParts: string[] = []
    for (const block of update.content) {
      if (
        isPlainRecord(block)
        && block.type === 'content'
        && isPlainRecord(block.content)
        && block.content.type === 'text'
        && typeof block.content.text === 'string'
      ) {
        textParts.push(block.content.text)
      }
    }
    if (textParts.length > 0) return textParts.join('\n')
  }
  if (update.rawOutput !== undefined) {
    return update.rawOutput
  }
  return undefined
}

function extractUsageFromPromptResult(rawUsage: unknown): NativeChatTokenUsage | undefined {
  if (!isPlainRecord(rawUsage)) return undefined
  return normalizeNativeChatTokenUsage({
    inputTokens: rawUsage.inputTokens ?? rawUsage.input_tokens ?? rawUsage.prompt_tokens,
    outputTokens: rawUsage.outputTokens ?? rawUsage.output_tokens ?? rawUsage.completion_tokens,
    totalTokens: rawUsage.totalTokens ?? rawUsage.total_tokens,
    cacheReadTokens: rawUsage.cachedReadTokens ?? rawUsage.cacheReadTokens ?? rawUsage.cache_read_input_tokens,
    cacheWriteTokens: rawUsage.cachedWriteTokens ?? rawUsage.cacheWriteTokens ?? rawUsage.cache_creation_input_tokens,
  })
}

function buildSpawnInvocation(
  runtime: DeepSeekRuntimeLaunchSpec,
  patchFilePath: string,
): { readonly executable: string; readonly args: string[] } {
  const executable = runtime.executable?.trim() || runtime.nodeExecutable?.trim() || ''
  if (!executable) {
    throw new NativeChatAdapterError('TOOL_NOT_INSTALLED', NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED)
  }
  let baseArgs: string[]
  if (runtime.args && runtime.args.length > 0) {
    baseArgs = [...runtime.args]
  } else if (runtime.entrypoint && runtime.entrypoint.trim()) {
    baseArgs = ['--no-global-search-paths', runtime.entrypoint.trim(), '--profile', 'acp']
  } else {
    baseArgs = ['--profile', 'acp']
  }
  return {
    executable,
    args: [...baseArgs, '--patch', patchFilePath],
  }
}

function resolveProbeTempParent(probeTempRoot?: string): string {
  const candidate = probeTempRoot?.trim() || os.tmpdir()
  return fs.realpathSync.native(candidate)
}

/**
 * 创建纯 electron/ 自研的 DeepSeek Harness (`dsh --profile acp`) 原生对话适配器：
 * - 零 vendor/ 或 @codexhost/* 源码/包依赖
 * - 每次会话独享 127.0.0.1 回环 HTTP 转发网关 + 一次性令牌，真实密钥永不进子进程 env
 * - 严格读写边界声明（DEEPSEEK_PERMISSION_BOUNDARIES）与诚实降级
 */
export function createDeepSeekNativeChatAdapter(
  deps: DeepSeekNativeChatAdapterDeps,
): NativeChatProviderAdapter {
  const rpcTimeoutMs = deps.rpcTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS
  const stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  const closeGraceMs = deps.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS
  const verifiedAskSupported = deps.verifiedAskSupported === true

  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const sessions = new Map<string, ActiveDeepSeekSession>()
  const observedSecrets = new Set<string>()

  function trackSecret(secret: string | undefined): void {
    if (typeof secret === 'string' && secret.trim().length >= 3) {
      observedSecrets.add(secret)
    }
  }

  function currentSensitiveValues(): readonly string[] {
    const combined = [...(deps.getSensitiveValues?.() ?? []), ...observedSecrets]
    return [...new Set(combined.filter((s) => typeof s === 'string' && s.length >= 3))]
  }

  function sanitizeText(raw: string): string {
    let text = raw
    for (const secret of currentSensitiveValues()) {
      text = text.split(secret).join('[REDACTED]')
    }
    return redactDiagnosticText(redactSecretShapes(text), {
      userHome: deps.userHome,
      sensitiveValues: currentSensitiveValues(),
    })
  }

  function emitEvent(event: NativeChatAdapterEvent): void {
    for (const listener of [...listeners]) {
      listener(event)
    }
  }

  function toAdapterError(
    error: unknown,
    upstreamError?: DeepSeekLoopbackUpstreamError,
  ): NativeChatAdapterError {
    if (error instanceof NativeChatAdapterError) return error

    if (upstreamError) {
      const normalized = mapErrorToNativeChatError(
        {
          statusCode: upstreamError.statusCode,
          code: upstreamError.code,
          kind: upstreamError.kind,
          message: upstreamError.message,
          error: upstreamError.errorObject,
        },
        { redact: sanitizeText },
      )
      return new NativeChatAdapterError(normalized.code, sanitizeText(upstreamError.message), {
        customerMessage: normalized.customerMessage,
        retryable: normalized.retryable,
        ...(normalized.actionHint !== undefined ? { actionHint: normalized.actionHint } : {}),
        statusCode: upstreamError.statusCode,
        ...(upstreamError.kind !== undefined ? { kind: upstreamError.kind } : {}),
      })
    }

    const rawMsg = error instanceof Error ? error.message : String(error)
    const safeMsg = sanitizeText(rawMsg)
    if (error instanceof AcpJsonRpcError) {
      const normalized = mapErrorToNativeChatError(
        {
          code: error.rpcCode,
          message: [safeMsg, extractRelayErrorDetail(error.data)].filter(Boolean).join(' '),
        },
        { fallbackCode: 'PROVIDER_RESPONSE_FAILED', redact: sanitizeText },
      )
      return new NativeChatAdapterError(normalized.code, safeMsg, {
        customerMessage: normalized.customerMessage,
        retryable: normalized.retryable,
        ...(normalized.actionHint !== undefined ? { actionHint: normalized.actionHint } : {}),
      })
    }

    const normalized = mapErrorToNativeChatError(
      error && typeof error === 'object' ? error : safeMsg,
      { redact: sanitizeText },
    )
    return new NativeChatAdapterError(normalized.code, safeMsg, {
      customerMessage: normalized.customerMessage,
      retryable: normalized.retryable,
      ...(normalized.actionHint !== undefined ? { actionHint: normalized.actionHint } : {}),
    })
  }

  async function readOptions(input: NativeChatReadOptionsInput = {}): Promise<NativeChatProviderOptions> {
    if (input.signal?.aborted) {
      throw new NativeChatAdapterError('ABORT_ERR', 'readOptions aborted')
    }

    const timeoutMs = input.timeoutMs ?? rpcTimeoutMs
    const runtime = await deps.launchRuntime({
      purpose: 'read-options',
      ...(input.projectFolder ? { projectFolder: input.projectFolder } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
    const dirs = await deps.resolveDirectory({ purpose: 'read-options' })

    const probeParent = resolveProbeTempParent(dirs.probeTempRoot)
    const probeRoot = fs.mkdtempSync(path.join(probeParent, 'xingmang-dsh-probe-'))
    const probeDshHome = path.join(probeRoot, 'home')
    const probeSessionsDir = path.join(probeRoot, 'sessions')
    const probeWorkspace = path.join(probeRoot, 'workspace')
    fs.mkdirSync(probeDshHome, { recursive: true, mode: 0o700 })
    fs.mkdirSync(probeSessionsDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(probeWorkspace, { recursive: true, mode: 0o700 })

    const modelDefs = normalizeModelDefs(runtime.models)
    const providerId = runtime.providerId?.trim() || 'xingmang-deepseek'

    let probeGateway: DeepSeekLoopbackGateway | null = null
    let patchHandle: DeepSeekPatchHandle | null = null
    let acpClient: DeepSeekAcpClient | null = null

    try {
      probeGateway = await startDeepSeekLoopbackGateway({
        allowedModels: modelDefs.map((m) => m.id),
        resolveUpstream: async () => {
          throw new Error('探测选项期间禁止向模型发送请求')
        },
      })

      patchHandle = await writeDeepSeekSessionPatchFile({
        patchRootDirectory: probeDshHome,
        sessionsDirectory: probeSessionsDir,
        providerId,
        loopbackBaseUrl: probeGateway.baseUrl,
        models: modelDefs,
        defaultModelId: runtime.defaultModelId ?? modelDefs[0]?.id ?? null,
        sessionTag: 'probe',
      })

      const env = buildDeepSeekAcpEnvironment({
        dshHome: probeDshHome,
        loopbackToken: probeGateway.token,
        baseEnv: runtime.baseEnv,
        trustedOnly: runtime.trustedOnly ?? runtime.windowsExecutionMode === 'trusted-only',
      })

      const invocation = buildSpawnInvocation(runtime, patchHandle.patchFilePath)
      acpClient = spawnDeepSeekAcpClient({
        executable: invocation.executable,
        args: invocation.args,
        cwd: probeDshHome,
        env,
        spawnProcess: deps.spawnProcess,
        resolveWindowsSystemExecutable: deps.resolveWindowsSystemExecutable,
        signalProcessGroup: deps.signalProcessGroup,
        userHome: deps.userHome,
        getSensitiveValues: currentSensitiveValues,
        defaultRpcTimeoutMs: timeoutMs,
      })

      await acpClient.initialize(timeoutMs)
      const started = await acpClient.newSession({
        cwd: input.projectFolder?.trim() || probeWorkspace,
        timeoutMs,
      })

      const initialState = acpClient.getObservedState()
      let currentConfig = started.configOptions ?? initialState.configOptions
      const modesState = started.modes ?? initialState.modes
      const modelsState = started.models ?? initialState.models

      const modelOption = findModelConfigOption(currentConfig)
      const flatModelChoices = modelOption ? flattenAcpSelectChoices(modelOption.options) : []
      const allWireValues = flatModelChoices.length > 0
        ? flatModelChoices.map((c) => c.value)
        : (modelsState?.availableModels.map((m) => m.modelId) ?? modelDefs.map((m) => m.id))

      const modelDefById = new Map(modelDefs.map((m) => [m.id, m]))
      const discoveredEntries: Array<{
        readonly wireValue: string
        readonly id: string
        readonly displayName: string
        readonly supportsImages: boolean
        readonly contextWindowTokens: number | null
      }> = []

      if (flatModelChoices.length > 0) {
        for (const choice of flatModelChoices) {
          const displayId = dshWireModelToDisplayId(choice.value, allWireValues)
          const tuple = parseDshModelTuple(choice.value)
          const runtimeDef = modelDefById.get(displayId) ?? (tuple ? modelDefById.get(tuple[1]) : undefined)
          const wireCtx = extractPositiveContextWindow((choice as unknown as { contextWindowTokens?: unknown; contextWindow?: unknown }).contextWindowTokens
            ?? (choice as unknown as { contextWindow?: unknown }).contextWindow)
          discoveredEntries.push({
            wireValue: choice.value,
            id: displayId,
            displayName: runtimeDef?.displayName ?? (choice.name.trim() || displayId),
            supportsImages: runtimeDef?.supportsImages ?? false,
            contextWindowTokens: wireCtx,
          })
        }
      } else if (modelsState?.availableModels.length) {
        for (const entry of modelsState.availableModels) {
          const displayId = dshWireModelToDisplayId(entry.modelId, allWireValues)
          const tuple = parseDshModelTuple(entry.modelId)
          const runtimeDef = modelDefById.get(displayId) ?? (tuple ? modelDefById.get(tuple[1]) : undefined)
          const wireCtx = extractPositiveContextWindow((entry as unknown as { contextWindowTokens?: unknown; contextWindow?: unknown }).contextWindowTokens
            ?? (entry as unknown as { contextWindow?: unknown }).contextWindow)
          discoveredEntries.push({
            wireValue: entry.modelId,
            id: displayId,
            displayName: runtimeDef?.displayName ?? (entry.name.trim() || displayId),
            supportsImages: runtimeDef?.supportsImages ?? false,
            contextWindowTokens: wireCtx,
          })
        }
      } else {
        for (const def of modelDefs) {
          discoveredEntries.push({
            wireValue: def.id,
            id: def.id,
            displayName: def.displayName ?? def.id,
            supportsImages: def.supportsImages ?? false,
            contextWindowTokens: null,
          })
        }
      }

      const effortByWireValue = new Map<string, ReturnType<typeof extractEffortsFromConfigOptions>>()
      const initialWireModel = modelOption?.currentValue ?? modelsState?.currentModelId ?? discoveredEntries[0]?.wireValue
      if (initialWireModel) {
        effortByWireValue.set(initialWireModel, extractEffortsFromConfigOptions(currentConfig))
      }

      if (modelOption && started.sessionId) {
        for (const entry of discoveredEntries.slice(0, MAX_PROBED_MODELS)) {
          if (effortByWireValue.has(entry.wireValue)) continue
          try {
            const updated = await acpClient.setConfigOption({
              sessionId: started.sessionId,
              configId: modelOption.id,
              value: entry.wireValue,
              timeoutMs,
            })
            currentConfig = updated.configOptions
            effortByWireValue.set(entry.wireValue, extractEffortsFromConfigOptions(currentConfig))
          } catch {
            // 探测单个型号失败时诚实留空思考强度
          }
        }
      }

      const rawDefaultWire = runtime.defaultModelId
        ? (resolveDshWireModelValue(runtime.defaultModelId, modelOption, modelsState) ?? runtime.defaultModelId)
        : (initialWireModel ?? discoveredEntries[0]?.wireValue ?? null)
      const defaultDisplayId = rawDefaultWire
        ? (discoveredEntries.find((e) => e.wireValue === rawDefaultWire || e.id === rawDefaultWire)?.id ?? discoveredEntries[0]?.id ?? null)
        : (discoveredEntries[0]?.id ?? null)

      const builtModels: NativeChatModelOption[] = discoveredEntries.map((entry) => {
        const effortInfo = effortByWireValue.get(entry.wireValue) ?? {
          supportsReasoningEffort: false,
          reasoningEfforts: null,
          defaultReasoningEffort: null,
        }
        return {
          id: entry.id,
          displayName: entry.displayName,
          isDefault: entry.id === defaultDisplayId,
          supportsImages: entry.supportsImages,
          contextWindowTokens: entry.contextWindowTokens,
          supportsReasoningEffort: effortInfo.supportsReasoningEffort,
          reasoningEfforts: effortInfo.reasoningEfforts,
          defaultReasoningEffort: effortInfo.defaultReasoningEffort,
        }
      })

      const selectedModel = input.modelId
        ? (builtModels.find((m) => m.id === input.modelId) ?? builtModels.find((m) => m.isDefault) ?? builtModels[0])
        : (builtModels.find((m) => m.isDefault) ?? builtModels[0])

      const permissionOption = findPermissionConfigOption(currentConfig)
      let permissionModes: ChatPermissionMode[]
      if (permissionOption) {
        const mapped = flattenAcpSelectChoices(permissionOption.options)
          .map((choice) => mapWirePermissionToChatMode(choice.value, verifiedAskSupported))
          .filter((mode): mode is ChatPermissionMode => mode !== null)
        permissionModes = [...new Set(mapped)]
      } else {
        permissionModes = verifiedAskSupported
          ? ['ask', 'accept-edits', 'full-access']
          : ['accept-edits', 'full-access']
      }

      const permissionBoundaries = DEEPSEEK_PERMISSION_BOUNDARIES.filter((entry) =>
        permissionModes.includes(entry.mode),
      )

      const interactionOption = findInteractionModeConfigOption(currentConfig, permissionOption)
      const hasPlanInModes = Boolean(modesState?.availableModes.some((m) => m.id === 'plan'))
      const hasPlanInConfig = Boolean(
        interactionOption && flattenAcpSelectChoices(interactionOption.options).some((c) => c.value === 'plan'),
      )
      const supportsPlanMode = hasPlanInModes || hasPlanInConfig
      const interactionModeSupport: ChatInteractionModeSupport = supportsPlanMode
        ? { supported: true, modes: ['default', 'plan'], defaultMode: 'default' }
        : { supported: false }

      return {
        providerId: 'deepseek',
        models: builtModels,
        defaultModelId: defaultDisplayId,
        effortOptions: selectedModel?.supportsReasoningEffort ? (selectedModel.reasoningEfforts ?? null) : null,
        defaultEffort: selectedModel?.supportsReasoningEffort ? (selectedModel.defaultReasoningEffort ?? null) : null,
        contextWindowTokens: selectedModel?.contextWindowTokens ?? null,
        permissionModes,
        defaultPermissionMode: verifiedAskSupported && permissionModes.includes('ask') ? 'ask' : null,
        permissionBoundaries,
        interactionModeSupport,
        supportsPlanMode,
      }
    } catch (error) {
      throw toAdapterError(error)
    } finally {
      if (acpClient) {
        const exited = await acpClient.close(300).catch(() => false)
        if (!exited) {
          await acpClient.forceKill().catch(() => undefined)
        }
      }
      if (probeGateway) {
        await probeGateway.close().catch(() => undefined)
      }
      if (patchHandle) {
        await patchHandle.cleanup().catch(() => undefined)
      }
      await fs.promises.rm(probeRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async function applySessionOptions(
    acpClient: DeepSeekAcpClient,
    acpSessionId: string,
    opts: {
      readonly modelId?: string | null
      readonly reasoningEffort?: string | null
      readonly permissionMode?: ChatPermissionMode
      readonly interactionMode?: ChatInteractionMode | null
      readonly timeoutMs: number
    },
  ): Promise<{
    readonly modelId: string | null
    readonly reasoningEffort: string | null
    readonly observedPermissionMode: ChatPermissionMode | undefined
    readonly interactionMode: ChatInteractionMode | null
  }> {
    let state = acpClient.getObservedState()
    let configOptions = state.configOptions

    // 1. 先切模型（切换模型后会刷新该模型专属的 reasoning_effort 选项列表）
    if (opts.modelId !== undefined && opts.modelId !== null) {
      const modelOption = findModelConfigOption(configOptions)
      if (modelOption) {
        const wireModel = resolveDshWireModelValue(opts.modelId, modelOption, state.models)
        if (!wireModel) {
          throw new NativeChatAdapterError('MODEL_UNAVAILABLE', NATIVE_CHAT_GUARD_MESSAGES.unsupportedModel)
        }
        if (modelOption.currentValue !== wireModel) {
          const updated = await acpClient.setConfigOption({
            sessionId: acpSessionId,
            configId: modelOption.id,
            value: wireModel,
            timeoutMs: opts.timeoutMs,
          })
          configOptions = updated.configOptions
        }
      }
    }

    // 2. 再设置思考强度（兼容 DSH '' <-> 'default'）
    if (opts.reasoningEffort !== undefined && opts.reasoningEffort !== null) {
      const effortOption = findEffortConfigOption(configOptions)
      if (!effortOption) {
        throw new NativeChatAdapterError('EFFORT_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedEffort)
      }
      const choices = flattenAcpSelectChoices(effortOption.options)
      const wireEffort = normalizedEffortToDshWire(opts.reasoningEffort, choices)
      if (!choices.some((c) => c.value === wireEffort)) {
        throw new NativeChatAdapterError('EFFORT_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedEffort)
      }
      if (effortOption.currentValue !== wireEffort) {
        const updated = await acpClient.setConfigOption({
          sessionId: acpSessionId,
          configId: effortOption.id,
          value: wireEffort,
          timeoutMs: opts.timeoutMs,
        })
        configOptions = updated.configOptions
      }
    }

    // 3. 写入并核对权限档位
    if (opts.permissionMode !== undefined) {
      const permissionOption = findPermissionConfigOption(configOptions)
      if (permissionOption) {
        const wirePerm = resolveWirePermissionForChatMode(opts.permissionMode, permissionOption)
        if (!wirePerm) {
          throw new NativeChatAdapterError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedPermissionMode)
        }
        if (permissionOption.currentValue !== wirePerm) {
          const updated = await acpClient.setConfigOption({
            sessionId: acpSessionId,
            configId: permissionOption.id,
            value: wirePerm,
            timeoutMs: opts.timeoutMs,
          })
          configOptions = updated.configOptions
        }
      }
    }

    // 4. 写入交互模式（仅当支持 plan 或需从 plan 切回 default）
    if (opts.interactionMode !== undefined && opts.interactionMode !== null) {
      state = acpClient.getObservedState()
      const permissionOption = findPermissionConfigOption(configOptions)
      const interactionOption = findInteractionModeConfigOption(configOptions, permissionOption)
      const hasPlanInConfig = Boolean(
        interactionOption && flattenAcpSelectChoices(interactionOption.options).some((c) => c.value === 'plan'),
      )
      const hasPlanInModes = Boolean(state.modes?.availableModes.some((m) => m.id === 'plan'))
      if (opts.interactionMode === 'plan') {
        if (hasPlanInConfig && interactionOption) {
          if (interactionOption.currentValue !== 'plan') {
            const updated = await acpClient.setConfigOption({
              sessionId: acpSessionId,
              configId: interactionOption.id,
              value: 'plan',
              timeoutMs: opts.timeoutMs,
            })
            configOptions = updated.configOptions
          }
        } else if (hasPlanInModes) {
          if (state.modes?.currentModeId !== 'plan') {
            await acpClient.setMode({ sessionId: acpSessionId, modeId: 'plan', timeoutMs: opts.timeoutMs })
          }
        } else {
          throw new NativeChatAdapterError('INTERACTION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.unsupportedInteractionMode)
        }
      } else if (opts.interactionMode === 'default') {
        if (hasPlanInConfig && interactionOption && interactionOption.currentValue === 'plan') {
          const choices = flattenAcpSelectChoices(interactionOption.options).map((c) => c.value)
          const fallbackMode = choices.includes('default') ? 'default' : choices.find((c) => c !== 'plan')
          if (fallbackMode) {
            const updated = await acpClient.setConfigOption({
              sessionId: acpSessionId,
              configId: interactionOption.id,
              value: fallbackMode,
              timeoutMs: opts.timeoutMs,
            })
            configOptions = updated.configOptions
          }
        } else if (hasPlanInModes && state.modes?.currentModeId === 'plan') {
          const fallbackMode = state.modes.availableModes.find((m) => m.id === 'default')?.id
            ?? state.modes.availableModes.find((m) => m.id !== 'plan')?.id
          if (fallbackMode) {
            await acpClient.setMode({ sessionId: acpSessionId, modeId: fallbackMode, timeoutMs: opts.timeoutMs })
          }
        }
      }
    }

    state = acpClient.getObservedState()
    configOptions = state.configOptions
    const finalModelOpt = findModelConfigOption(configOptions)
    const finalEffortOpt = findEffortConfigOption(configOptions)
    const finalPermOpt = findPermissionConfigOption(configOptions)
    const finalInterOpt = findInteractionModeConfigOption(configOptions, finalPermOpt)

    const allModelWireValues = finalModelOpt
      ? flattenAcpSelectChoices(finalModelOpt.options).map((c) => c.value)
      : (state.models?.availableModels.map((m) => m.modelId) ?? [])
    const rawCurrentModel = finalModelOpt?.currentValue ?? state.models?.currentModelId
    const landedModelId = rawCurrentModel
      ? dshWireModelToDisplayId(rawCurrentModel, allModelWireValues)
      : (opts.modelId ?? null)

    const landedEffort = finalEffortOpt
      ? dshWireEffortToNormalized(finalEffortOpt.currentValue)
      : (opts.reasoningEffort ?? null)

    let observedPermissionMode: ChatPermissionMode | undefined
    if (finalPermOpt) {
      const mapped = mapWirePermissionToChatMode(finalPermOpt.currentValue, verifiedAskSupported)
      if (mapped) {
        observedPermissionMode = mapped
      } else if (finalPermOpt.currentValue === 'read-only' && opts.permissionMode !== undefined) {
        // read-only 不可充当 accept-edits / full-access，显式返回让守卫识别不一致并关停
        observedPermissionMode = 'ask'
      }
    }

    const landedInteractionMode: ChatInteractionMode | null =
      finalInterOpt?.currentValue === 'plan' || state.modes?.currentModeId === 'plan'
        ? 'plan'
        : (opts.interactionMode ?? null)

    return {
      modelId: landedModelId,
      reasoningEffort: landedEffort,
      observedPermissionMode,
      interactionMode: landedInteractionMode,
    }
  }

  async function openOrResumeSession(
    input: NativeChatAdapterOpenOrResumeSessionInput,
  ): Promise<NativeChatSessionHandle> {
    if (input.signal?.aborted) {
      throw new NativeChatAdapterError('ABORT_ERR', 'openOrResumeSession aborted')
    }
    if (input.permissionMode === 'ask' && !verifiedAskSupported) {
      throw new NativeChatAdapterError('PERMISSION_MODE_REQUIRED', NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_REQUIRED)
    }

    const timeoutMs = input.timeoutMs ?? rpcTimeoutMs
    const runtime = await deps.launchRuntime({
      purpose: 'session',
      projectFolder: input.projectFolder,
      nativeSessionId: input.nativeSessionId,
      signal: input.signal,
    })
    const dirs = await deps.resolveDirectory({
      purpose: 'session',
      nativeSessionId: input.nativeSessionId,
    })

    const modelDefs = normalizeModelDefs(runtime.models)
    const patchModels: DeepSeekPatchModelSpec[] = modelDefs.length > 0
      ? modelDefs
      : (input.modelId ? [{ id: input.modelId }] : [])
    const providerId = runtime.providerId?.trim() || 'xingmang-deepseek'

    let gateway: DeepSeekLoopbackGateway | null = null
    let patchHandle: DeepSeekPatchHandle | null = null
    let acpClient: DeepSeekAcpClient | null = null
    let sessionRef: ActiveDeepSeekSession | null = null

    try {
      gateway = await startDeepSeekLoopbackGateway({
        allowedModels: patchModels.map((m) => m.id),
        allowLoopbackUpstream: deps.allowLoopbackUpstream,
        requestTimeoutMs: deps.upstreamRequestTimeoutMs,
        resolveUpstream: async () => {
          const target = await deps.resolveUpstream({
            purpose: 'request',
            nativeSessionId: sessionRef?.nativeSessionId ?? input.nativeSessionId ?? undefined,
            modelId: sessionRef?.modelId ?? input.modelId ?? null,
          })
          trackSecret(target.apiKey)
          return target
        },
      })

      patchHandle = await writeDeepSeekSessionPatchFile({
        patchRootDirectory: dirs.patchDirectory ?? path.join(dirs.dshHome, 'xingmang-sessions'),
        sessionsDirectory: dirs.sessionsDirectory,
        providerId,
        loopbackBaseUrl: gateway.baseUrl,
        models: patchModels,
        defaultModelId: input.modelId ?? runtime.defaultModelId ?? patchModels[0]?.id ?? null,
        sessionTag: input.nativeSessionId ?? undefined,
      })

      const env = buildDeepSeekAcpEnvironment({
        dshHome: dirs.dshHome,
        loopbackToken: gateway.token,
        baseEnv: runtime.baseEnv,
        trustedOnly: runtime.trustedOnly ?? runtime.windowsExecutionMode === 'trusted-only',
      })

      const invocation = buildSpawnInvocation(runtime, patchHandle.patchFilePath)
      const handleSessionUpdate = (notification: { readonly sessionId: string; readonly update: Record<string, unknown> }) => {
        const s = sessionRef
        if (!s || s.closing || s.disconnected) return
        const turn = s.activeTurn
        if (!turn || turn.stopped) return
        const update = notification.update
        const updateType = update.sessionUpdate

        if (updateType === 'agent_message_chunk' || updateType === 'agent_thought_chunk') {
          const content = isPlainRecord(update.content) ? update.content : null
          if (content && content.type === 'text' && typeof content.text === 'string' && content.text.length > 0) {
            emitEvent({
              type: 'text-delta',
              nativeSessionId: s.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              delta: content.text,
              channel: updateType === 'agent_thought_chunk' ? 'reasoning' : 'text',
            })
          }
          return
        }

        if (updateType === 'tool_call') {
          const actionId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
          if (!actionId) return
          const actionType = typeof update.kind === 'string' && update.kind ? update.kind : 'other'
          const toolName = typeof update.name === 'string' && update.name ? update.name : undefined
          const title = typeof update.title === 'string' && update.title
            ? update.title
            : (toolName ?? actionType)
          const tracked: TrackedToolCall = {
            actionType,
            title,
            ...(toolName ? { toolName } : {}),
            started: true,
            completed: false,
          }
          turn.toolCalls.set(actionId, tracked)
          emitEvent({
            type: 'action-started',
            nativeSessionId: s.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            actionId,
            actionType,
            title,
            ...(toolName ? { toolName } : {}),
            ...(update.rawInput !== undefined ? { arguments: update.rawInput } : {}),
          })
          if (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled' || update.status === 'canceled') {
            tracked.completed = true
            const output = extractToolOutput(update)
            const status = update.status === 'failed'
              ? 'failed'
              : update.status === 'cancelled' || update.status === 'canceled'
                ? 'canceled'
                : 'completed'
            emitEvent({
              type: 'action-completed',
              nativeSessionId: s.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              actionId,
              actionType,
              title,
              ...(toolName ? { toolName } : {}),
              status,
              ...(output !== undefined ? { output } : {}),
              ...(status === 'failed' && typeof output === 'string' ? { error: output } : {}),
            })
          }
          return
        }

        if (updateType === 'tool_call_update') {
          const actionId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
          if (!actionId) return
          let tracked = turn.toolCalls.get(actionId)
          const actionType = typeof update.kind === 'string' && update.kind ? update.kind : (tracked?.actionType ?? 'other')
          const toolName = typeof update.name === 'string' && update.name ? update.name : tracked?.toolName
          const title = typeof update.title === 'string' && update.title ? update.title : (tracked?.title ?? toolName ?? actionType)
          if (!tracked) {
            tracked = { actionType, title, ...(toolName ? { toolName } : {}), started: true, completed: false }
            turn.toolCalls.set(actionId, tracked)
            emitEvent({
              type: 'action-started',
              nativeSessionId: s.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              actionId,
              actionType,
              title,
              ...(toolName ? { toolName } : {}),
              ...(update.rawInput !== undefined ? { arguments: update.rawInput } : {}),
            })
          } else {
            tracked.actionType = actionType
            tracked.title = title
            if (toolName) tracked.toolName = toolName
          }

          if (!tracked.completed && (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled' || update.status === 'canceled')) {
            tracked.completed = true
            const output = extractToolOutput(update)
            const status = update.status === 'failed'
              ? 'failed'
              : update.status === 'cancelled' || update.status === 'canceled'
                ? 'canceled'
                : 'completed'
            emitEvent({
              type: 'action-completed',
              nativeSessionId: s.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              actionId,
              actionType,
              title,
              ...(toolName ? { toolName } : {}),
              status,
              ...(output !== undefined ? { output } : {}),
              ...(status === 'failed' && typeof output === 'string' ? { error: output } : {}),
            })
          }
        }
      }

      const handlePermissionRequest = (rpcId: string | number, params: AcpRequestPermissionParams) => {
        const s = sessionRef
        if (!s || s.closing || s.disconnected || !s.activeTurn || s.activeTurn.stopped) {
          void s?.acpClient.replyPermissionRequest(rpcId, { outcome: 'cancelled' }).catch(() => undefined)
          return
        }
        const allowOnceOption = params.options.find((o) => o.kind === 'allow_once') ?? null
        const rejectOnceOption = params.options.find((o) => o.kind === 'reject_once') ?? null

        if (s.permissionMode === 'full-access' && allowOnceOption) {
          void s.acpClient.replyPermissionRequest(rpcId, {
            outcome: 'selected',
            optionId: allowOnceOption.optionId,
          }).catch(() => undefined)
          return
        }

        const approvalId = `apr-${params.toolCall.toolCallId}-${String(rpcId)}`
        const allowedDecisions = allowOnceOption ? (['allow-once', 'deny'] as const) : (['deny'] as const)
        s.activeTurn.pendingApprovals.set(approvalId, {
          approvalId,
          rpcId,
          allowOnceOption,
          rejectOnceOption,
        })
        const toolName = (typeof params.toolCall.name === 'string' && params.toolCall.name)
          || (typeof params.toolCall.kind === 'string' && params.toolCall.kind)
          || (typeof params.toolCall.title === 'string' && params.toolCall.title)
          || 'tool'
        const summary = (typeof params.toolCall.title === 'string' && params.toolCall.title)
          || toolName
        emitEvent({
          type: 'approval-requested',
          nativeSessionId: s.nativeSessionId,
          turnId: s.activeTurn.turnId,
          requestId: s.activeTurn.requestId,
          approvalId,
          toolName,
          summary,
          ...(params.toolCall.rawInput !== undefined ? { arguments: params.toolCall.rawInput } : {}),
          allowedDecisions: [...allowedDecisions],
        })
      }

      const handleUnexpectedExit = (info: {
        readonly code: number | null
        readonly signal: NodeJS.Signals | null
        readonly error?: Error
        readonly stderr: string
      }) => {
        const s = sessionRef
        if (!s || s.closing || s.disconnected) return
        s.disconnected = true
        const activeTurn = s.activeTurn
        s.activeTurn = null
        if (sessions.get(s.nativeSessionId) === s) {
          sessions.delete(s.nativeSessionId)
        }
        void s.gateway.close().catch(() => undefined)
        void s.patchHandle.cleanup().catch(() => undefined)
        const rawReason = [
          info.error?.message ?? `dsh exited (code=${String(info.code)}, signal=${String(info.signal)})`,
          info.stderr.trim(),
        ].filter(Boolean).join(': ')
        emitEvent({
          type: 'disconnected',
          nativeSessionId: s.nativeSessionId,
          ...(activeTurn ? { turnId: activeTurn.turnId, requestId: activeTurn.requestId } : {}),
          reason: sanitizeText(rawReason),
        })
      }

      acpClient = spawnDeepSeekAcpClient({
        executable: invocation.executable,
        args: invocation.args,
        cwd: dirs.dshHome,
        env,
        spawnProcess: deps.spawnProcess,
        resolveWindowsSystemExecutable: deps.resolveWindowsSystemExecutable,
        signalProcessGroup: deps.signalProcessGroup,
        userHome: deps.userHome,
        getSensitiveValues: currentSensitiveValues,
        defaultRpcTimeoutMs: timeoutMs,
        onSessionUpdate: handleSessionUpdate,
        onPermissionRequest: handlePermissionRequest,
        onUnexpectedExit: handleUnexpectedExit,
      })

      await acpClient.initialize(timeoutMs)
      const requestedId = typeof input.nativeSessionId === 'string' && input.nativeSessionId.trim()
        ? input.nativeSessionId.trim()
        : undefined
      const started = requestedId
        ? await acpClient.resumeSession({ sessionId: requestedId, cwd: input.projectFolder, timeoutMs })
        : await acpClient.newSession({ cwd: input.projectFolder, timeoutMs })

      if (input.signal?.aborted) {
        throw new NativeChatAdapterError('ABORT_ERR', 'openOrResumeSession aborted')
      }

      const applied = await applySessionOptions(acpClient, started.sessionId, {
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
        permissionMode: input.permissionMode,
        interactionMode: input.interactionMode,
        timeoutMs,
      })

      const nativeSessionId = requestedId ?? started.sessionId
      sessionRef = {
        nativeSessionId,
        acpSessionId: started.sessionId,
        projectFolder: input.projectFolder,
        modelId: applied.modelId,
        reasoningEffort: applied.reasoningEffort,
        permissionMode: applied.observedPermissionMode ?? input.permissionMode,
        interactionMode: applied.interactionMode,
        acpClient,
        gateway,
        patchHandle,
        activeTurn: null,
        closing: false,
        disconnected: false,
      }

      const existing = sessions.get(nativeSessionId)
      if (existing && existing !== sessionRef) {
        const closedCleanly = await closeSingleSession(existing, closeGraceMs).catch(() => false)
        if (!closedCleanly) {
          await forceTerminateSingleSession(existing)
        }
      }
      sessions.set(nativeSessionId, sessionRef)

      return {
        nativeSessionId,
        resumed: Boolean(requestedId),
        projectFolder: input.projectFolder,
        modelId: applied.modelId,
        reasoningEffort: applied.reasoningEffort,
        permissionMode: applied.observedPermissionMode ?? input.permissionMode,
        interactionMode: applied.interactionMode,
      }
    } catch (error) {
      if (acpClient) {
        const exited = await acpClient.close(300).catch(() => false)
        if (!exited) await acpClient.forceKill().catch(() => undefined)
      }
      if (gateway) await gateway.close().catch(() => undefined)
      if (patchHandle) await patchHandle.cleanup().catch(() => undefined)
      throw toAdapterError(error)
    }
  }

  async function sendMessage(
    input: NativeChatAdapterSendMessageInput,
  ): Promise<NativeChatAdapterSendMessageResult> {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closing || session.disconnected) {
      throw new NativeChatAdapterError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND)
    }
    if (session.activeTurn) {
      throw new NativeChatAdapterError('TURN_ALREADY_RUNNING', NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING)
    }
    if (input.signal?.aborted) {
      throw new NativeChatAdapterError('ABORT_ERR', 'sendMessage aborted')
    }
    if (input.permissionMode === 'ask' && !verifiedAskSupported) {
      throw new NativeChatAdapterError('PERMISSION_MODE_REQUIRED', NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_REQUIRED)
    }

    const timeoutMs = input.timeoutMs ?? rpcTimeoutMs
    session.gateway.resetObservedTurnState()

    const applied = await applySessionOptions(session.acpClient, session.acpSessionId, {
      modelId: input.modelId,
      reasoningEffort: input.reasoningEffort,
      permissionMode: input.permissionMode,
      interactionMode: input.interactionMode,
      timeoutMs,
    })

    if (session.closing || session.disconnected || input.signal?.aborted) {
      return {
        requestId: input.requestId,
        nativeSessionId: session.nativeSessionId,
        turnId: input.turnId?.trim() || `turn-${randomUUID()}`,
        accepted: false,
      }
    }

    session.modelId = applied.modelId
    session.reasoningEffort = applied.reasoningEffort
    session.interactionMode = applied.interactionMode
    const effectivePermissionMode = applied.observedPermissionMode ?? input.permissionMode
    session.permissionMode = effectivePermissionMode

    const turnId = input.turnId?.trim() || `turn-${randomUUID()}`
    const turnState: ActiveTurnState = {
      turnId,
      requestId: input.requestId,
      stopped: false,
      settled: false,
      toolCalls: new Map(),
      pendingApprovals: new Map(),
      promptPromise: Promise.resolve(),
    }
    session.activeTurn = turnState

    emitEvent({
      type: 'turn-started',
      nativeSessionId: session.nativeSessionId,
      turnId,
      requestId: input.requestId,
      modelId: session.modelId,
      permissionMode: effectivePermissionMode,
      interactionMode: session.interactionMode,
    })

    if (effectivePermissionMode !== input.permissionMode) {
      turnState.stopped = true
      turnState.settled = true
      session.activeTurn = null
      return {
        requestId: input.requestId,
        nativeSessionId: session.nativeSessionId,
        turnId,
        accepted: true,
      }
    }

    const promptRpcPromise = session.acpClient.prompt({
      sessionId: session.acpSessionId,
      prompt: [{ type: 'text', text: input.text }],
      timeoutMs: null,
    })

    const settledPromise = promptRpcPromise.then(
      (promptResp) => {
        turnState.settled = true
        if (session.activeTurn === turnState) {
          session.activeTurn = null
        }
        if (turnState.stopped || session.closing || session.disconnected) return

        const gatewayUsage = session.gateway.getLastObservedUsage()
        const acpUsage = extractUsageFromPromptResult(promptResp.usage)
        const usage = gatewayUsage ?? acpUsage
        if (usage !== undefined) {
          emitEvent({
            type: 'usage',
            nativeSessionId: session.nativeSessionId,
            turnId,
            requestId: input.requestId,
            usage,
          })
        }

        emitEvent({
          type: 'turn-completed',
          nativeSessionId: session.nativeSessionId,
          turnId,
          requestId: input.requestId,
          ...(usage !== undefined ? { usage } : {}),
          ...(promptResp.stopReason ? { stopReason: promptResp.stopReason } : {}),
        })
      },
      (error) => {
        turnState.settled = true
        if (session.activeTurn === turnState) {
          session.activeTurn = null
        }
        if (turnState.stopped || session.closing || session.disconnected) return

        const upstreamErr = session.gateway.getLastUpstreamError()
        const adapterError = toAdapterError(error, upstreamErr)
        const normalizedError = mapErrorToNativeChatError(adapterError, { redact: sanitizeText })
        emitEvent({
          type: 'turn-failed',
          nativeSessionId: session.nativeSessionId,
          turnId,
          requestId: input.requestId,
          error: normalizedError,
        })
      },
    )

    ;(turnState as { promptPromise: Promise<void> }).promptPromise = settledPromise

    return {
      requestId: input.requestId,
      nativeSessionId: session.nativeSessionId,
      turnId,
      accepted: true,
    }
  }

  async function stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatStopTurnResult> {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closing || session.disconnected) {
      return {
        nativeSessionId: input.nativeSessionId,
        stoppedTurnId: input.turnId ?? null,
        abortedUpstream: false,
        stopped: false,
      }
    }

    const turn = session.activeTurn
    const stoppedTurnId = turn?.turnId ?? input.turnId ?? null
    if (turn) {
      turn.stopped = true
      for (const pending of [...turn.pendingApprovals.values()]) {
        void session.acpClient.replyPermissionRequest(pending.rpcId, {
          outcome: 'cancelled',
        }).catch(() => undefined)
      }
      turn.pendingApprovals.clear()
    }

    session.gateway.abortActiveRequests()
    await session.acpClient.cancel({ sessionId: session.acpSessionId }).catch(() => undefined)

    if (!turn || turn.settled) {
      if (session.activeTurn === turn) session.activeTurn = null
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId,
        abortedUpstream: true,
        stopped: true,
      }
    }

    const waitMs = (input.timeoutMs ?? stopTimeoutMs) + 250
    const settledBeforeTimeout = await Promise.race([
      turn.promptPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), waitMs)
        timer.unref?.()
      }),
    ])

    if (!settledBeforeTimeout) {
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId,
        abortedUpstream: false,
        stopped: false,
      }
    }

    if (session.activeTurn === turn) session.activeTurn = null
    return {
      nativeSessionId: session.nativeSessionId,
      stoppedTurnId,
      abortedUpstream: true,
      stopped: true,
    }
  }

  async function respondApproval(
    input: NativeChatRespondApprovalInput,
  ): Promise<NativeChatRespondApprovalResult> {
    if (input.decision !== 'allow-once' && input.decision !== 'deny') {
      throw new NativeChatAdapterError('PERMISSION_MODE_UNSUPPORTED', NATIVE_CHAT_GUARD_MESSAGES.allowAlwaysUnsupported)
    }

    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closing || session.disconnected || !session.activeTurn) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }

    const pending = session.activeTurn.pendingApprovals.get(input.approvalId)
    if (!pending) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }

    if (input.decision === 'allow-once') {
      if (!pending.allowOnceOption) {
        throw new NativeChatAdapterError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_GUARD_MESSAGES.disallowedApprovalDecision,
        )
      }
      session.activeTurn.pendingApprovals.delete(input.approvalId)
      await session.acpClient.replyPermissionRequest(pending.rpcId, {
        outcome: 'selected',
        optionId: pending.allowOnceOption.optionId,
      })
      return {
        approvalId: input.approvalId,
        decision: 'allow-once',
        accepted: true,
      }
    }

    session.activeTurn.pendingApprovals.delete(input.approvalId)
    await session.acpClient.replyPermissionRequest(
      pending.rpcId,
      pending.rejectOnceOption
        ? { outcome: 'selected', optionId: pending.rejectOnceOption.optionId }
        : { outcome: 'cancelled' },
    )
    return {
      approvalId: input.approvalId,
      decision: 'deny',
      accepted: true,
    }
  }

  async function closeSingleSession(
    session: ActiveDeepSeekSession,
    graceMs: number,
  ): Promise<boolean> {
    session.closing = true
    if (session.activeTurn) {
      session.activeTurn.stopped = true
      for (const pending of [...session.activeTurn.pendingApprovals.values()]) {
        void session.acpClient.replyPermissionRequest(pending.rpcId, {
          outcome: 'cancelled',
        }).catch(() => undefined)
      }
      session.activeTurn.pendingApprovals.clear()
    }
    await session.gateway.close().catch(() => undefined)
    const exited = await session.acpClient.close(graceMs).catch(() => false)
    if (!exited) {
      return false
    }
    await session.patchHandle.cleanup().catch(() => undefined)
    if (sessions.get(session.nativeSessionId) === session) {
      sessions.delete(session.nativeSessionId)
    }
    return true
  }

  async function forceTerminateSingleSession(session: ActiveDeepSeekSession): Promise<void> {
    session.closing = true
    if (session.activeTurn) {
      session.activeTurn.stopped = true
      session.activeTurn.pendingApprovals.clear()
    }
    await Promise.allSettled([
      session.gateway.close(),
      session.acpClient.forceKill(),
    ])
    await session.patchHandle.cleanup().catch(() => undefined)
    if (sessions.get(session.nativeSessionId) === session) {
      sessions.delete(session.nativeSessionId)
    }
  }

  async function close(options?: NativeChatCloseOptions): Promise<NativeChatCloseResult> {
    const graceMs = options?.timeoutMs
      ? Math.max(20, Math.min(closeGraceMs, Math.floor(options.timeoutMs * 0.6)))
      : closeGraceMs

    if (options?.nativeSessionId) {
      const target = sessions.get(options.nativeSessionId)
      if (!target) {
        return { closed: true, forced: false, timedOut: false }
      }
      const closedCleanly = await closeSingleSession(target, graceMs)
      return { closed: closedCleanly, forced: false, timedOut: false }
    }

    const targets = [...sessions.values()]
    if (targets.length === 0) {
      return { closed: true, forced: false, timedOut: false }
    }
    const results = await Promise.all(targets.map((s) => closeSingleSession(s, graceMs)))
    return {
      closed: results.every(Boolean),
      forced: false,
      timedOut: false,
    }
  }

  async function forceTerminate(options?: NativeChatCloseOptions): Promise<void> {
    if (options?.nativeSessionId) {
      const target = sessions.get(options.nativeSessionId)
      if (target) {
        await forceTerminateSingleSession(target)
      }
      return
    }
    const targets = [...sessions.values()]
    await Promise.all(targets.map((s) => forceTerminateSingleSession(s)))
  }

  function subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    providerId: 'deepseek',
    readOptions,
    openOrResumeSession,
    sendMessage,
    stopTurn,
    respondApproval,
    close,
    forceTerminate,
    subscribe,
  }
}
