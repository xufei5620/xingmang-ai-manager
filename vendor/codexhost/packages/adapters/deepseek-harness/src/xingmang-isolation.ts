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
  // Stock presets shipped by dsh-web-app
  "preset-standard",
  "preset-chat",
  "preset-ptc",
  "preset-minimal",
  "preset-cordis",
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

export interface DeepSeekCustomProviderModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly input?: readonly ("text" | "image")[];
}

export interface DeepSeekCustomProviderConfig {
  readonly provider: string;
  readonly api: "openai-completions" | "anthropic-messages";
  readonly baseURL: string;
  readonly apiKeyEnv?: string;
  readonly models: readonly DeepSeekCustomProviderModel[];
}

export interface DeepSeekIsolationOptions {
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

export function buildDeepSeekIsolationPatchYaml(options: DeepSeekIsolationOptions = {}): string {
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

  for (const pluginId of DSH_DISABLED_PLUGIN_IDS) {
    patchRows.push({ id: pluginId, disabled: true });
  }
  if (disableOfficial) {
    for (const pluginId of DSH_OFFICIAL_PLUGIN_IDS) {
      patchRows.push({ id: pluginId, disabled: true });
    }
  }

  // Override host-plane native tool registry and preset registry.
  patchRows.push({
    id: "tool-registry-native",
    disabled: false,
    config: { allow: allowedTools },
  });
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
      return {
        id: entry.id,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
        ...(entry.maxTokens !== undefined ? { maxTokens: entry.maxTokens } : {}),
        input: entry.input ? [...entry.input] : ["text"],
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
