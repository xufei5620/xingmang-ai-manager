import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const XINGMANG_DSH_AGENT_PRESET = "xingmang";
export const XINGMANG_DSH_PATCH_FILENAME = "xingmang-isolation.patch.yml";
export const DEFAULT_DSH_MCP_TOOL_CALL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_DSH_MCP_TOOL_CALL_TIMEOUT_MS = 2_147_483_647;

/**
 * Plugin row IDs from `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app`
 * disabled in Xingmang isolation mode to eliminate telemetry, analytics,
 * feedback capture, folder instruction/skill/plugin scanning, residual tools,
 * background title LLM calls, and stock presets.
 */
export const DSH_DISABLED_PLUGIN_IDS = [
  // Telemetry, product analytics, and user feedback
  "session-telemetry-otel",
  "otel",
  "desktop-product-telemetry",
  "product-analytics",
  "message-feedback",
  "command-feedback",
  "ui-message-feedback",
  // Folder instruction readers, skill discovery, plugin/package managers, HMR
  "agent-instructions",
  "skill-filesystem",
  "skill",
  "skill-office",
  "office-kit",
  "upstream-skills",
  "plugin-manager",
  "plugin-inventory",
  "plugin-package-inventory-deepseek",
  "plugin-recommendations",
  "creation-recommendations",
  "session-log-download",
  "ui-deliverables",
  "hmr",
  "mcp-account",
  // Background LLM title generation & extraneous UI/CUA/import plugins
  "session-title-llm",
  "deepseek-chat-import",
  "cua-runtime",
  "ui-cua",
  "workspace-changes",
  "schedule",
  "ui-agent-preset",
  "entry-customization",
  // Built-in and residual tools + host-plane delegation/planning services
  "mcp-resources",
  "tool-agent-team",
  "agent-team",
  "tool-bash",
  "tool-pwsh",
  "tool-jobs",
  "tool-fs",
  "tool-fs-search",
  "tool-skill",
  "goal",
  "goal-round-driver",
  "command-goal",
  "tool-goal",
  "plan-mode",
  "compaction-basic",
  "command-compact",
  "tool-result-pruner",
  "tool-todo",
  "tool-web",
  "web",
  "web-search-deepseek",
  "web-deepseek-api",
  "web-fetch-http",
  "tool-subagent-control",
  "tool-subagent",
  "tool-subagent-fork",
  "subagent",
  "subagent-spawn-in-process",
  "subagent-fork-in-process",
  "workflow-ptc",
  "tool-workflow",
  "tool-plugin-manager",
  "tool-session-control",
  // Host/provider retry executor: disable everywhere so zero retries happen on errors
  "llm-retry",
  // Stock presets shipped by dsh-web-app
  "preset-standard",
  "preset-chat",
  "preset-ptc",
  "preset-minimal",
  "preset-cordis",
] as const;

export const DSH_NATIVE_WORKSPACE_DISABLED_PLUGIN_IDS = [
  // Telemetry, product analytics, and user feedback
  "session-telemetry-otel",
  "otel",
  "desktop-product-telemetry",
  "product-analytics",
  "message-feedback",
  "command-feedback",
  "ui-message-feedback",
  // Folder instruction readers, skill discovery, plugin/package managers, HMR
  "agent-instructions",
  "skill-filesystem",
  "skill",
  "skill-office",
  "office-kit",
  "upstream-skills",
  "plugin-manager",
  "plugin-inventory",
  "plugin-package-inventory-deepseek",
  "plugin-recommendations",
  "creation-recommendations",
  "session-log-download",
  "ui-deliverables",
  "hmr",
  "mcp-account",
  // Background LLM title generation & extraneous UI/CUA/import plugins
  "session-title-llm",
  "deepseek-chat-import",
  "cua-runtime",
  "ui-cua",
  "workspace-changes",
  "schedule",
  "ui-agent-preset",
  "entry-customization",
  "tool-skill",
  "tool-plugin-manager",
  "tool-plugin-market",
  // Disable retry executor so failures never silently retry
  "llm-retry",
] as const;

export const DSH_OFFICIAL_PLUGIN_IDS = [
  "deepseek-account",
  "llm-deepseek",
  "llm-deepseek-account",
] as const;

export type DeepSeekMcpServerConfig =
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
      readonly cwd?: string;
      readonly toolCallTimeoutMs?: number;
    }
  | {
      readonly transport: "streamable-http";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly toolCallTimeoutMs?: number;
    };

export interface DeepSeekCompactionOptions {
  readonly auto?: boolean;
  readonly thresholdRatio?: number;
  readonly headroomTokens?: number;
  readonly retainRatio?: number;
  readonly retainTokens?: number;
  readonly maxTokens?: number;
}

export type DeepSeekIsolationMode = "xingmang-isolated" | "native-workspace";

export interface DeepSeekCustomProviderModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly input?: readonly ("text" | "image")[];
  readonly reasoningEfforts?: false | Readonly<Record<string, string | null>>;
}

export interface DeepSeekCustomProviderConfig {
  readonly provider: string;
  readonly api: "openai-completions" | "anthropic-messages";
  readonly baseURL: string;
  readonly apiKeyEnv?: string;
  readonly models: readonly DeepSeekCustomProviderModel[];
}

export interface DeepSeekIsolationOptions {
  readonly mode?: DeepSeekIsolationMode;
  readonly platform?: NodeJS.Platform;
  readonly agentPreset?: string;
  readonly dshHomeDir?: string;
  readonly dshHomeRoot?: string;
  readonly sessionsDir?: string;
  readonly patchFilename?: string;
  readonly mcpServers?: Readonly<Record<string, DeepSeekMcpServerConfig>>;
  readonly allowedTools?: readonly string[];
  readonly customProvider?: DeepSeekCustomProviderConfig;
  readonly defaultModel?: {
    readonly provider: string;
    readonly model: string;
  };
  readonly compaction?: DeepSeekCompactionOptions;
  readonly systemPromptPrefix?: string;
  readonly disableOfficialDeepSeek?: boolean;
  readonly keepDshHomeOnDispose?: boolean;
}

export interface DeepSeekIsolationHandle {
  readonly dshHome: string;
  readonly patchPath: string;
  readonly env: Readonly<Record<string, string>>;
  dispose(): Promise<void>;
}

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

function assertValidServerName(serverName: string): void {
  if (!SERVER_NAME_PATTERN.test(serverName)) {
    throw new Error(`DeepSeek isolation invalid MCP server name: ${JSON.stringify(serverName)}`);
  }
}

const PATCH_FILENAME_PATTERN = /^xingmang-isolation(?:-[A-Za-z0-9._-]+)?\.patch\.yml$/u;
const STALE_PATCH_FILENAME_PATTERN = /^xingmang-isolation(?:-[A-Za-z0-9._-]+)?\.patch\.ya?ml$/u;

function assertValidPatchFilename(value: string): string {
  if (!PATCH_FILENAME_PATTERN.test(value) || value.includes("..")) {
    throw new Error(`DeepSeek isolation invalid patchFilename: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertValidId(value: string, label: string): void {
  if (typeof value !== "string" || value.trim() === "" || /[\r\n\0]/u.test(value)) {
    throw new Error(`DeepSeek isolation invalid ${label}`);
  }
}

function renderYamlDocument(rows: readonly unknown[]): string {
  // JSON values are a strict subset of YAML 1.2, so rendering top-level list
  // items as YAML sequence entries with JSON-serialized mappings guarantees
  // injection-free quoting/escaping across arbitrary paths and strings.
  const lines = rows.map((row) => `- ${JSON.stringify(row)}`);
  return `${lines.join("\n")}\n`;
}

const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

function validateReasoningEfforts(
  modelId: string,
  efforts: false | Readonly<Record<string, string | null>>,
): false | Record<string, string | null> {
  if (efforts === false) return false;
  const entries = Object.entries(efforts);
  if (entries.length === 0) {
    throw new Error(`DeepSeek isolation model ${JSON.stringify(modelId)} has empty reasoningEfforts`);
  }
  const normalized: Record<string, string | null> = {};
  let hasActiveLevel = false;
  for (const [level, wire] of entries) {
    if (!VALID_THINKING_LEVELS.has(level)) {
      throw new Error(`DeepSeek isolation model ${JSON.stringify(modelId)} has invalid reasoning level ${JSON.stringify(level)}`);
    }
    if (level !== "off") hasActiveLevel = true;
    if (wire === null) {
      if (level !== "off") {
        throw new Error(`DeepSeek isolation model ${JSON.stringify(modelId)} reasoningEfforts.${level} cannot be null`);
      }
      normalized[level] = null;
    } else {
      assertValidId(wire, `customProvider.model.reasoningEfforts.${level}`);
      normalized[level] = wire;
    }
  }
  if (!hasActiveLevel) {
    throw new Error(`DeepSeek isolation model ${JSON.stringify(modelId)} reasoningEfforts needs at least one non-off level`);
  }
  return normalized;
}

const DEFAULT_NATIVE_PLAN_MODE_SECTION =
  "You are in plan mode. Explore read-only and prepare a concrete implementation plan before making changes; do not mutate workspace files until the user approves the plan through exit_plan_mode or switches out of plan mode.";

function buildNativeWorkspacePresetPlugins(
  options: DeepSeekIsolationOptions,
  systemPromptPrefix: string,
  compactionConfig: Record<string, unknown>,
  allowedTools: readonly string[],
): unknown[] {
  const platform = options.platform ?? process.platform;
  const plugins: unknown[] = [
    {
      id: "persona",
      name: "@deepseek-ai/dsh-persona",
      config: { prefix: systemPromptPrefix },
    },
    {
      id: "time-context",
      name: "@deepseek-ai/dsh-time-context",
    },
    {
      id: "tool-bash",
      name: "@deepseek-ai/dsh-tool-bash",
      disabled: platform === "win32",
    },
    {
      id: "tool-pwsh",
      name: "@deepseek-ai/dsh-tool-pwsh",
      disabled: platform !== "win32",
    },
    {
      id: "tool-fs",
      name: "@deepseek-ai/dsh-tool-fs",
    },
    {
      id: "tool-fs-search",
      name: "@deepseek-ai/dsh-tool-fs-search",
      config: { sampleOverCapGlobResults: false },
    },
    {
      id: "tool-jobs",
      name: "@deepseek-ai/dsh-tool-jobs",
    },
    {
      id: "tool-schedule",
      name: "@deepseek-ai/dsh-tool-schedule",
    },
    {
      id: "command-goal",
      name: "@deepseek-ai/dsh-command-goal",
    },
    {
      id: "tool-goal",
      name: "@deepseek-ai/dsh-tool-goal",
    },
    {
      id: "planning",
      name: "cordis:group",
      group: true,
      isolate: { planMode: true },
      config: [
        {
          id: "plan-mode",
          name: "@deepseek-ai/dsh-plan-mode",
          config: { section: DEFAULT_NATIVE_PLAN_MODE_SECTION },
        },
      ],
    },
    {
      id: "compaction",
      name: "cordis:group",
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        {
          id: "compaction-basic",
          name: "@deepseek-ai/dsh-compaction-basic",
          config: compactionConfig,
        },
        {
          id: "command-compact",
          name: "@deepseek-ai/dsh-command-compact",
        },
        {
          id: "tool-result-pruner",
          name: "@deepseek-ai/dsh-compaction-tool-result-pruner",
          config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
        },
      ],
    },
    {
      id: "delegation",
      name: "cordis:group",
      group: true,
      isolate: { workflowEngine: true },
      config: [
        {
          id: "tool-subagent-control",
          name: "@deepseek-ai/dsh-tool-subagent-control",
          config: { interrupt: false },
        },
        {
          id: "tool-subagent",
          name: "@deepseek-ai/dsh-tool-subagent",
          config: {
            provider: "spawn",
            toolName: "subagent",
            modelSelection: true,
            modelDiscovery: true,
          },
        },
        {
          id: "tool-subagent-fork",
          name: "@deepseek-ai/dsh-tool-subagent",
          config: { provider: "fork", toolName: "subagent_fork" },
        },
      ],
    },
    {
      id: "tool-ask-user",
      name: "@deepseek-ai/dsh-tool-ask-user",
    },
    {
      id: "tool-todo",
      name: "@deepseek-ai/dsh-tool-todo",
      config: { allowParallelInProgress: true },
    },
    {
      id: "tool-web",
      name: "@deepseek-ai/dsh-tool-web",
      config: { fetch: true, searchTimeoutMs: 60000 },
    },
    {
      id: "present",
      name: "@deepseek-ai/dsh-tool-present",
    },
    {
      id: "tool-document",
      name: "@deepseek-ai/dsh-tool-document",
    },
  ];
  if (allowedTools.length > 0) {
    plugins.push({
      id: "tool-registry-native",
      name: "@deepseek-ai/dsh-tool-registry-native",
      config: { allow: allowedTools },
    });
  }
  return plugins;
}

const STOCK_PRESET_OVERRIDES = [
  { rowId: "preset-standard", id: "standard", order: 1 },
  { rowId: "preset-chat", id: "chat", order: 2 },
  { rowId: "preset-ptc", id: "ptc", order: 3 },
  { rowId: "preset-minimal", id: "minimal", order: 4 },
  { rowId: "preset-cordis", id: "cordis", order: 5 },
] as const;

export function buildDeepSeekIsolationPatchYaml(options: DeepSeekIsolationOptions = {}): string {
  const mode: DeepSeekIsolationMode = options.mode ?? "xingmang-isolated";
  const isNativeWorkspace = mode === "native-workspace";
  const agentPreset = options.agentPreset ?? XINGMANG_DSH_AGENT_PRESET;
  assertValidId(agentPreset, "agentPreset");

  const allowedTools = [...(options.allowedTools ?? [])];
  for (const toolName of allowedTools) {
    assertValidId(toolName, "allowedTool");
  }

  const systemPromptPrefix = options.systemPromptPrefix ?? "You are a helpful AI assistant.";
  const customProvider = options.customProvider;
  const disableOfficial = options.disableOfficialDeepSeek ?? customProvider !== undefined;

  const patchRows: unknown[] = [];
  const disabledPluginIds = isNativeWorkspace
    ? DSH_NATIVE_WORKSPACE_DISABLED_PLUGIN_IDS
    : DSH_DISABLED_PLUGIN_IDS;

  for (const pluginId of disabledPluginIds) {
    patchRows.push({ id: pluginId, disabled: true });
  }
  if (disableOfficial) {
    for (const pluginId of DSH_OFFICIAL_PLUGIN_IDS) {
      patchRows.push({ id: pluginId, disabled: true });
    }
  }

  // Override host-plane native tool registry and preset registry.
  if (!isNativeWorkspace || allowedTools.length > 0) {
    patchRows.push({
      id: "tool-registry-native",
      disabled: false,
      config: { allow: allowedTools },
    });
  }
  patchRows.push({
    id: "agent-preset-registry",
    disabled: false,
    config: { default: agentPreset },
  });
  patchRows.push({
    id: "system-prompt",
    config: { personaPrefix: systemPromptPrefix },
  });
  // Keep dsh-api-session-controller satisfied via ctx.sessionQuery without loading node:sqlite or writing SQLite on disk.
  patchRows.push({
    id: "session-query-sqlite",
    disabled: false,
    config: { path: ":memory:", openAt: "never" },
  });
  if (options.sessionsDir !== undefined && options.sessionsDir.trim() !== "") {
    assertValidId(options.sessionsDir, "sessionsDir");
    patchRows.push({
      id: "session-persistence-jsonl",
      disabled: false,
      config: { root: options.sessionsDir },
    });
  }

  const defaultModel =
    options.defaultModel ??
    (customProvider && customProvider.models[0]
      ? { provider: customProvider.provider, model: customProvider.models[0].id }
      : undefined);
  if (defaultModel) {
    assertValidId(defaultModel.provider, "defaultModel.provider");
    assertValidId(defaultModel.model, "defaultModel.model");
    patchRows.push({
      id: "agent-default-model",
      config: {
        provider: defaultModel.provider,
        model: defaultModel.model,
      },
    });
  }

  const inserts: unknown[] = [];

  if (customProvider) {
    assertValidId(customProvider.provider, "customProvider.provider");
    assertValidId(customProvider.baseURL, "customProvider.baseURL");
    if (customProvider.models.length === 0) {
      throw new Error("DeepSeek isolation customProvider requires at least one model");
    }
    const models = customProvider.models.map((entry) => {
      assertValidId(entry.id, "customProvider.model.id");
      const reasoningEfforts =
        entry.reasoningEfforts !== undefined
          ? validateReasoningEfforts(entry.id, entry.reasoningEfforts)
          : undefined;
      return {
        id: entry.id,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
        ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
        input: entry.input ? [...entry.input] : ["text"],
        ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      };
    });
    inserts.push({
      id: "llm-pi-ai-xingmang",
      name: "@deepseek-ai/dsh-llm-pi-ai/provider",
      config: {
        provider: customProvider.provider,
        api: customProvider.api,
        baseURL: customProvider.baseURL,
        ...(customProvider.apiKeyEnv ? { apiKeyEnv: customProvider.apiKeyEnv } : {}),
        retryPolicy: { mode: "normal", maxRetries: 0 },
        models,
      },
    });
  }

function resolveCompactionPluginConfig(options: DeepSeekIsolationOptions): Record<string, unknown> {
  const firstModel = options.customProvider?.models[0];
  const explicitWindow = firstModel?.contextWindow;
  const compaction = options.compaction ?? {};

  let defaultHeadroomTokens = 16_384;
  let defaultMaxTokens = 8_192;
  if (explicitWindow !== undefined) {
    const modelMaxTokens =
      firstModel?.maxTokens ?? Math.max(1, Math.min(8_192, Math.floor(explicitWindow * 0.2)));
    const messageBudget = Math.max(2, explicitWindow - modelMaxTokens);
    defaultHeadroomTokens = Math.max(1, Math.min(16_384, Math.floor(messageBudget * 0.15)));
    defaultMaxTokens = Math.max(1, Math.min(8_192, Math.floor(messageBudget * 0.25)));
  }

  return {
    auto: compaction.auto ?? true,
    headroomTokens: compaction.headroomTokens ?? defaultHeadroomTokens,
    maxTokens: compaction.maxTokens ?? defaultMaxTokens,
    ...(compaction.thresholdRatio !== undefined ? { thresholdRatio: compaction.thresholdRatio } : {}),
    ...(compaction.retainRatio !== undefined ? { retainRatio: compaction.retainRatio } : {}),
    ...(compaction.retainTokens !== undefined ? { retainTokens: compaction.retainTokens } : {}),
  };
}

function resolveMcpToolCallTimeoutMs(value: number | undefined): number {
  const resolved = value ?? DEFAULT_DSH_MCP_TOOL_CALL_TIMEOUT_MS;
  if (!Number.isSafeInteger(resolved) || resolved <= 0 || resolved > MAX_DSH_MCP_TOOL_CALL_TIMEOUT_MS) {
    throw new Error(
      `DeepSeek isolation invalid toolCallTimeoutMs: must be an integer in [1, ${String(MAX_DSH_MCP_TOOL_CALL_TIMEOUT_MS)}]`,
    );
  }
  return resolved;
}

  for (const [serverName, server] of Object.entries(options.mcpServers ?? {})) {
    assertValidServerName(serverName);
    const toolCallTimeoutMs = resolveMcpToolCallTimeoutMs(server.toolCallTimeoutMs);
    if (server.transport === "stdio") {
      assertValidId(server.command, `mcpServers.${serverName}.command`);
      inserts.push({
        id: `mcp-server-${serverName}`,
        name: "@deepseek-ai/dsh-mcp-manager/server",
        config: {
          serverName,
          transport: "stdio",
          command: server.command,
          args: server.args ? [...server.args] : [],
          ...(server.env ? { env: { ...server.env } } : {}),
          ...(server.cwd ? { cwd: server.cwd } : {}),
          toolCallTimeoutMs,
          toolLoading: "eager",
        },
      });
    } else {
      assertValidId(server.url, `mcpServers.${serverName}.url`);
      inserts.push({
        id: `mcp-server-${serverName}`,
        name: "@deepseek-ai/dsh-mcp-manager/server",
        config: {
          serverName,
          transport: "streamable-http",
          url: server.url,
          ...(server.headers ? { headers: { ...server.headers } } : {}),
          toolCallTimeoutMs,
          toolLoading: "eager",
        },
      });
    }
  }

  if (isNativeWorkspace) {
    const nativePlugins = buildNativeWorkspacePresetPlugins(
      options,
      systemPromptPrefix,
      resolveCompactionPluginConfig(options),
      allowedTools,
    );
    // Override stock presets so resuming an official dsh session keeps working without loading project rules/skills.
    for (const stock of STOCK_PRESET_OVERRIDES) {
      patchRows.push({
        id: stock.rowId,
        disabled: false,
        config: {
          id: stock.id,
          order: stock.order,
          plugins: nativePlugins,
        },
      });
    }
    inserts.push({
      id: `preset-${agentPreset}`,
      name: "@deepseek-ai/dsh-agent-preset",
      config: {
        id: agentPreset,
        order: 1,
        plugins: nativePlugins,
      },
    });
  } else {
    // Mount compaction-basic exclusively inside preset-xingmang so long sessions auto-compact
    // via the exact same routed provider/model and API key while keeping host-plane globals off.
    inserts.push({
      id: `preset-${agentPreset}`,
      name: "@deepseek-ai/dsh-agent-preset",
      config: {
        id: agentPreset,
        order: 1,
        plugins: [
          {
            id: "persona",
            name: "@deepseek-ai/dsh-persona",
            config: {
              prefix: systemPromptPrefix,
              complete: true,
              includeRuntimeContext: false,
            },
          },
          {
            id: "compaction",
            name: "cordis:group",
            group: true,
            isolate: { compaction: true },
            config: [
              {
                id: "compaction-basic",
                name: "@deepseek-ai/dsh-compaction-basic",
                config: resolveCompactionPluginConfig(options),
              },
            ],
          },
          {
            id: "optional-working-directory-context",
            name: "@deepseek-ai/dsh-working-directory-context",
            config: { required: false },
          },
          {
            id: "tool-registry-native",
            name: "@deepseek-ai/dsh-tool-registry-native",
            config: { allow: allowedTools },
          },
        ],
      },
    });
  }

  patchRows.push({ insert: inserts });
  return renderYamlDocument(patchRows);
}

export async function cleanupStaleDeepSeekIsolationPatchesInDir(
  directory: string,
  options: { readonly shouldKeepFilename?: (filename: string) => boolean } = {},
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    return [];
  }

  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!STALE_PATCH_FILENAME_PATTERN.test(entry.name)) continue;
    if (options.shouldKeepFilename?.(entry.name)) continue;
    const candidate = join(directory, entry.name);
    try {
      await rm(candidate);
      removed.push(candidate);
    } catch {
      // Skip ENOENT or transient lock so one occupied patch does not block worker startup.
    }
  }
  return removed;
}

export async function cleanupStaleDeepSeekIsolationPatches(dshHomesRoot: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dshHomesRoot, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    return [];
  }

  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    removed.push(...(await cleanupStaleDeepSeekIsolationPatchesInDir(join(dshHomesRoot, entry.name))));
  }
  return removed;
}

export async function prepareDeepSeekIsolation(
  options: DeepSeekIsolationOptions = {},
): Promise<DeepSeekIsolationHandle> {
  const patchFilename = options.patchFilename
    ? assertValidPatchFilename(options.patchFilename)
    : XINGMANG_DSH_PATCH_FILENAME;
  let dshHome: string;
  let keepOnDispose: boolean;
  if (options.dshHomeDir) {
    dshHome = options.dshHomeDir;
    await mkdir(dshHome, { recursive: true, mode: 0o700 });
    await chmod(dshHome, 0o700).catch(() => undefined);
    keepOnDispose = options.keepDshHomeOnDispose ?? true;
    await rm(join(dshHome, patchFilename), { force: true }).catch(() => undefined);
  } else {
    const root = options.dshHomeRoot ?? tmpdir();
    await mkdir(root, { recursive: true, mode: 0o700 });
    dshHome = await mkdtemp(join(root, "xingmang-dsh-home-"));
    keepOnDispose = options.keepDshHomeOnDispose ?? false;
  }
  const patchPath = join(dshHome, patchFilename);
  const patchYaml = buildDeepSeekIsolationPatchYaml(options);
  await writeFile(patchPath, patchYaml, { encoding: "utf8", mode: 0o600 });

  let disposed = false;
  return {
    dshHome,
    patchPath,
    env: {
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: "1",
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      if (keepOnDispose) {
        // Persistent per-session directories retain conversation history, but the startup patch
        // embeds runtime MCP env/headers and must never remain on disk after session shutdown.
        await rm(patchPath, { force: true }).catch(() => undefined);
        return;
      }
      await rm(dshHome, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
