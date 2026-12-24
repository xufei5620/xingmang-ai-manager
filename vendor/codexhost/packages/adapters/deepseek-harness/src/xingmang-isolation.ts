import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const XINGMANG_DSH_AGENT_PRESET = "xingmang";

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
    }
  | {
      readonly transport: "streamable-http";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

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
  readonly dshHomeRoot?: string;
  readonly mcpServers?: Readonly<Record<string, DeepSeekMcpServerConfig>>;
  readonly allowedTools?: readonly string[];
  readonly customProvider?: DeepSeekCustomProviderConfig;
  readonly defaultModel?: {
    readonly provider: string;
    readonly model: string;
  };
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

  for (const [serverName, server] of Object.entries(options.mcpServers ?? {})) {
    assertValidServerName(serverName);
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
          toolLoading: "eager",
        },
      });
    }
  }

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

export async function prepareDeepSeekIsolation(
  options: DeepSeekIsolationOptions = {},
): Promise<DeepSeekIsolationHandle> {
  const root = options.dshHomeRoot ?? tmpdir();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dshHome = await mkdtemp(join(root, "xingmang-dsh-home-"));
  const patchPath = join(dshHome, "xingmang-isolation.patch.yml");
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
      if (disposed || options.keepDshHomeOnDispose) return;
      disposed = true;
      await rm(dshHome, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
