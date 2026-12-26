import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ClaudeCodeAdapter } from "@codexhost/adapter-claude-code";
import { withNodeRuntimeOnPath } from "@codexhost/harness-discovery";
import {
  DEFAULT_DSH_MCP_TOOL_CALL_TIMEOUT_MS,
  DSH_DISABLED_PLUGIN_IDS,
  DSH_NATIVE_WORKSPACE_DISABLED_PLUGIN_IDS,
  DSH_OFFICIAL_PLUGIN_IDS,
  XINGMANG_DSH_AGENT_PRESET,
  XINGMANG_DSH_PATCH_FILENAME,
  buildDeepSeekIsolationPatchYaml,
  cleanupStaleDeepSeekIsolationPatches,
  cleanupStaleDeepSeekIsolationPatchesInDir,
  prepareDeepSeekIsolation,
} from "@codexhost/adapter-deepseek-harness";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR_ROOT = existsSync(join(HERE, "..", "package.json"))
  ? resolve(HERE, "..")
  : resolve(HERE, "..", "..");

function parsePatchRows(yamlText: string): Array<Record<string, unknown>> {
  return yamlText
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      assert.ok(line.startsWith("- "), `Expected YAML sequence item, got: ${line}`);
      return JSON.parse(line.slice(2)) as Record<string, unknown>;
    });
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (full.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

test("DeepSeek isolation patch disables telemetry, residual tools, folder readers, and stock presets", () => {
  const yamlText = buildDeepSeekIsolationPatchYaml({
    allowedTools: [
      "mcp__xingmang__xingmang_list_files",
      "mcp__xingmang__xingmang_delete_file",
    ],
    customProvider: {
      provider: "xingmang-gateway",
      api: "openai-completions",
      baseURL: "http://127.0.0.1:4123/v1",
      apiKeyEnv: "XINGMANG_MODEL_API_KEY",
      models: [{ id: "deepseek-chat", name: "deepseek-chat", input: ["text"] }],
    },
    mcpServers: {
      xingmang: {
        transport: "stdio",
        command: process.execPath,
        args: ["fake-mcp.mjs"],
        cwd: "C:\\workspace\\customer",
        env: { XINGMANG_WORKSPACE_DIR: "C:\\workspace\\customer" },
      },
    },
  });

  const rows = parsePatchRows(yamlText);
  const byId = new Map<string, Record<string, unknown>>();
  let inserts: Array<Record<string, unknown>> = [];

  for (const row of rows) {
    if (typeof row.id === "string") {
      byId.set(row.id, row);
    } else if (Array.isArray(row.insert)) {
      inserts = row.insert as Array<Record<string, unknown>>;
    }
  }

  for (const pluginId of DSH_DISABLED_PLUGIN_IDS) {
    assert.deepEqual(
      byId.get(pluginId),
      { id: pluginId, disabled: true },
      `Expected disabled row for ${pluginId}`,
    );
  }
  for (const officialId of DSH_OFFICIAL_PLUGIN_IDS) {
    assert.deepEqual(byId.get(officialId), { id: officialId, disabled: true });
  }

  // Host native tool registry must also be locked to exact allowlist
  assert.deepEqual(byId.get("tool-registry-native"), {
    id: "tool-registry-native",
    disabled: false,
    config: {
      allow: [
        "mcp__xingmang__xingmang_list_files",
        "mcp__xingmang__xingmang_delete_file",
      ],
    },
  });

  assert.deepEqual(byId.get("agent-preset-registry"), {
    id: "agent-preset-registry",
    disabled: false,
    config: { default: XINGMANG_DSH_AGENT_PRESET },
  });

  assert.deepEqual(byId.get("agent-default-model"), {
    id: "agent-default-model",
    config: { provider: "xingmang-gateway", model: "deepseek-chat" },
  });

  const insertedById = new Map(inserts.map((item) => [item.id as string, item]));
  const mcpRow = insertedById.get("mcp-server-xingmang");
  assert.ok(mcpRow, "Expected inserted mcp-server-xingmang row");
  assert.equal(mcpRow.name, "@deepseek-ai/dsh-mcp-manager/server");
  const mcpConfig = mcpRow.config as Record<string, unknown>;
  assert.equal(Object.hasOwn(mcpConfig, "enabled"), false, "Server row must omit enabled field");
  assert.equal(mcpConfig.toolCallTimeoutMs, DEFAULT_DSH_MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(mcpConfig.toolLoading, "eager");

  const presetRow = insertedById.get(`preset-${XINGMANG_DSH_AGENT_PRESET}`);
  assert.ok(presetRow, "Expected inserted preset-xingmang row");
  const presetPlugins = (presetRow.config as { plugins: Array<Record<string, unknown>> }).plugins;
  assert.deepEqual(
    presetPlugins.map((plugin) => plugin.name),
    [
      "@deepseek-ai/dsh-persona",
      "cordis:group",
      "@deepseek-ai/dsh-working-directory-context",
      "@deepseek-ai/dsh-tool-registry-native",
    ],
  );
  const compactionGroup = presetPlugins[1];
  assert.equal(compactionGroup?.id, "compaction");
  assert.equal(compactionGroup?.group, true);
  assert.deepEqual(compactionGroup?.isolate, { compaction: true });
  const compactionEntries = compactionGroup?.config as Array<Record<string, unknown>>;
  assert.equal(compactionEntries.length, 1);
  assert.equal(compactionEntries[0]?.id, "compaction-basic");
  assert.equal(compactionEntries[0]?.name, "@deepseek-ai/dsh-compaction-basic");
  const compactionCfg = compactionEntries[0]?.config as Record<string, unknown>;
  assert.equal(compactionCfg.auto, true);
  assert.equal(Object.hasOwn(compactionCfg, "summarizationProvider"), false);
  assert.equal(Object.hasOwn(compactionCfg, "summarizationModel"), false);
  assert.deepEqual(presetPlugins[3]?.config, {
    allow: [
      "mcp__xingmang__xingmang_list_files",
      "mcp__xingmang__xingmang_delete_file",
    ],
  });
});

test("buildDeepSeekIsolationPatchYaml scales compaction headroom for smaller context windows", () => {
  const yamlText = buildDeepSeekIsolationPatchYaml({
    allowedTools: ["mcp__xingmang__xingmang_list_files"],
    customProvider: {
      provider: "xingmang-gateway",
      api: "openai-completions",
      baseURL: "http://127.0.0.1:4123/v1",
      apiKeyEnv: "XINGMANG_MODEL_API_KEY",
      models: [{ id: "small-window", contextWindow: 1200, maxTokens: 200, input: ["text"] }],
    },
  });
  const rows = parsePatchRows(yamlText);
  const insertRow = rows.find((row) => Array.isArray(row.insert));
  const inserts = (insertRow?.insert ?? []) as Array<Record<string, unknown>>;
  const presetRow = inserts.find((item) => item.id === `preset-${XINGMANG_DSH_AGENT_PRESET}`);
  const presetPlugins = (presetRow?.config as { plugins: Array<Record<string, unknown>> }).plugins;
  const compactionGroup = presetPlugins.find((p) => p.id === "compaction");
  const compactionEntries = compactionGroup?.config as Array<Record<string, unknown>>;
  const compactionCfg = compactionEntries[0]?.config as Record<string, unknown>;
  assert.equal(compactionCfg.auto, true);
  assert.equal(compactionCfg.headroomTokens, 150);
  assert.equal(compactionCfg.maxTokens, 250);
});

test("2651-8: persistent DSH_HOME removes patch file on dispose while preserving session directory", async () => {
  const baseHandle = await prepareDeepSeekIsolation({
    allowedTools: ["mcp__xingmang__xingmang_list_files"],
  });
  const persistentDir = join(dirname(baseHandle.dshHome), `xm-persist-${Date.now()}`);
  await baseHandle.dispose();
  const transcriptFile = join(persistentDir, "session-history.db");
  const handle1 = await prepareDeepSeekIsolation({
    dshHomeDir: persistentDir,
    allowedTools: ["mcp__xingmang__xingmang_list_files"],
    mcpServers: {
      stdioSvc: {
        transport: "stdio",
        command: process.execPath,
        args: ["bridge.mjs"],
        env: { BRIDGE_TOKEN: "secret-env-token-001" },
      },
      httpSvc: {
        transport: "streamable-http",
        url: "http://127.0.0.1:4099/mcp",
        headers: { Authorization: "Bearer secret-header-token-002" },
      },
    },
  });
  try {
    mkdirSync(persistentDir, { recursive: true });
    writeFileSync(transcriptFile, "persisted-dsh-conversation", "utf8");
    assert.equal(handle1.dshHome, persistentDir);
    assert.equal(existsSync(handle1.patchPath), true);
    const livePatch = readFileSync(handle1.patchPath, "utf8");
    assert.match(livePatch, /secret-env-token-001/);
    assert.match(livePatch, /secret-header-token-002/);

    await handle1.dispose();
    assert.equal(existsSync(persistentDir), true);
    assert.equal(existsSync(transcriptFile), true);
    assert.equal(readFileSync(transcriptFile, "utf8"), "persisted-dsh-conversation");
    assert.equal(existsSync(handle1.patchPath), false);

    const handle2 = await prepareDeepSeekIsolation({
      dshHomeDir: persistentDir,
      allowedTools: ["mcp__xingmang__xingmang_delete_file"],
    });
    const regenerated = readFileSync(handle2.patchPath, "utf8");
    assert.match(regenerated, /xingmang_delete_file/);
    await handle2.dispose();
    assert.equal(existsSync(persistentDir), true);
    assert.equal(existsSync(transcriptFile), true);
    assert.equal(existsSync(handle2.patchPath), false);
  } finally {
    rmSync(persistentDir, { recursive: true, force: true });
  }
});

test("2651-8: cleanupStaleDeepSeekIsolationPatches clears leftover patches without touching session data", async () => {
  const homesRoot = mkdtempSync(join(tmpdir(), "xm-dsh-stale-patches-"));
  const sessionA = join(homesRoot, "session-a");
  const sessionB = join(homesRoot, "session-b");
  const dataA = join(sessionA, "dsh-data.json");
  const stalePatchA = join(sessionA, XINGMANG_DSH_PATCH_FILENAME);
  const dataB = join(sessionB, "dsh-data.json");
  try {
    mkdirSync(sessionA, { recursive: true });
    mkdirSync(sessionB, { recursive: true });
    writeFileSync(dataA, "{\"ok\":true}", "utf8");
    writeFileSync(stalePatchA, "- leftover-secret\n", "utf8");
    writeFileSync(dataB, "{\"keep\":true}", "utf8");

    const removed = await cleanupStaleDeepSeekIsolationPatches(homesRoot);
    assert.deepEqual(removed, [stalePatchA]);
    assert.equal(existsSync(stalePatchA), false);
    assert.equal(existsSync(sessionA), true);
    assert.equal(existsSync(dataA), true);
    assert.equal(existsSync(sessionB), true);
    assert.equal(existsSync(dataB), true);
  } finally {
    rmSync(homesRoot, { recursive: true, force: true });
  }
});

test("prepareDeepSeekIsolation creates isolated DSH_HOME and cleans up on dispose", async () => {
  const handle = await prepareDeepSeekIsolation({
    allowedTools: ["mcp__xingmang__xingmang_list_files"],
  });
  try {
    assert.equal(handle.env.DSH_HOME, handle.dshHome);
    assert.equal(handle.env.DSH_TELEMETRY_DISABLED, "1");
    assert.equal(existsSync(handle.patchPath), true);
    const content = readFileSync(handle.patchPath, "utf8");
    assert.match(content, /mcp__xingmang__xingmang_list_files/);
  } finally {
    await handle.dispose();
  }
  assert.equal(existsSync(handle.dshHome), false);
});

test("ClaudeCodeAdapter constructs cleanly with strict isolation defaults", async () => {
  const adapter = new ClaudeCodeAdapter({
    command: process.execPath,
    isolation: {
      settingSources: [],
      strictMcpConfig: true,
      tools: [],
      hooks: {},
      allowedMcpToolNames: ["mcp__xingmang__xingmang_list_files"],
    },
  });
  assert.equal(adapter.harnessId, "claude-code");
  await adapter.close();
});

test("vendor/codexhost source hygiene: zero shell:true, ComSpec, npx, or Claude todo tool flag", () => {
  const files = [
    ...collectSourceFiles(join(VENDOR_ROOT, "packages")),
    ...collectSourceFiles(join(VENDOR_ROOT, "runtime")),
  ];
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.equal(/shell:\s*true/u.test(text), false, `Forbidden shell:true in ${file}`);
    assert.equal(/\bComSpec\b/u.test(text), false, `Forbidden ComSpec in ${file}`);
    assert.equal(/CLAUDE_CODE_ENABLE_TODO_TOOLS/u.test(text), false, `Forbidden TODO env in ${file}`);
  assert.equal(/deepSeekNpx/u.test(text), false, `Forbidden npx launcher in ${file}`);
  }
});

test("M1-22 Step 2: session-query-sqlite memory/openAt=never, shared sessionsDir, scoped patches, and Electron node PATH guard", async () => {
  const sharedSessions = join(tmpdir(), "xm-shared-dsh-sessions");
  const rows = parsePatchRows(
    buildDeepSeekIsolationPatchYaml({
      sessionsDir: sharedSessions,
      allowedTools: ["mcp__xingmang__xingmang_list_files"],
    }),
  );
  const sqliteRow = rows.find((row) => row.id === "session-query-sqlite");
  assert.deepStrictEqual(sqliteRow, {
    id: "session-query-sqlite",
    disabled: false,
    config: { path: ":memory:", openAt: "never" },
  });
  const jsonlRow = rows.find((row) => row.id === "session-persistence-jsonl");
  assert.deepStrictEqual(jsonlRow, {
    id: "session-persistence-jsonl",
    disabled: false,
    config: { root: sharedSessions },
  });

  // Scoped patch filename in a shared DSH_HOME keeps parallel sessions isolated from each other
  const sharedHome = mkdtempSync(join(tmpdir(), "xm-dsh-shared-home-"));
  const authMarker = join(sharedHome, "credentials.json");
  writeFileSync(authMarker, "{\"account\":\"isolated\"}", "utf8");
  try {
    const h1 = await prepareDeepSeekIsolation({
      dshHomeDir: sharedHome,
      patchFilename: "xingmang-isolation-sess-1.patch.yml",
      sessionsDir: sharedSessions,
      allowedTools: ["tool_a"],
    });
    const h2 = await prepareDeepSeekIsolation({
      dshHomeDir: sharedHome,
      patchFilename: "xingmang-isolation-sess-2.patch.yml",
      sessionsDir: sharedSessions,
      allowedTools: ["tool_b"],
    });
    assert.equal(existsSync(h1.patchPath), true);
    assert.equal(existsSync(h2.patchPath), true);
    await h1.dispose();
    assert.equal(existsSync(h1.patchPath), false);
    assert.equal(existsSync(h2.patchPath), true);
    assert.equal(existsSync(authMarker), true);
    const cleaned = await cleanupStaleDeepSeekIsolationPatchesInDir(sharedHome);
    assert.deepEqual(cleaned, [h2.patchPath]);
    assert.equal(existsSync(authMarker), true);
    await h2.dispose();
  } finally {
    rmSync(sharedHome, { recursive: true, force: true });
  }

  // Invalid patchFilename rejected
  await assert.rejects(
    () => prepareDeepSeekIsolation({ patchFilename: "../escape.patch.yml" }),
    /invalid patchFilename/u,
  );

  // withNodeRuntimeOnPath skips Electron process.execPath when runtimeExecutable is omitted
  const originalVersions = process.versions;
  try {
    Object.defineProperty(process, "versions", {
      value: { ...originalVersions, electron: "43.0.0" },
      configurable: true,
    });
    const omittedEnv = withNodeRuntimeOnPath({ PATH: "/usr/bin" }, undefined, "linux");
    assert.equal(omittedEnv.PATH, "/usr/bin");
    const explicitEnv = withNodeRuntimeOnPath({ PATH: "/usr/bin" }, "/opt/node22/bin/node", "linux");
    assert.equal(explicitEnv.PATH, "/usr/bin:/opt/node22/bin");
  } finally {
    Object.defineProperty(process, "versions", { value: originalVersions, configurable: true });
  }
});

test("PR 2681: xingmang-isolated disables llm-retry and sets zero-retry policy; native-workspace enables native coding tools and preserves stock preset resume compatibility", () => {
  const isolatedYaml = buildDeepSeekIsolationPatchYaml({
    allowedTools: ["mcp__xingmang__xingmang_list_files"],
    customProvider: {
      provider: "xingmang-gateway",
      api: "openai-completions",
      baseURL: "http://127.0.0.1:4123/v1",
      apiKeyEnv: "XINGMANG_MODEL_API_KEY",
      models: [{ id: "deepseek-chat", input: ["text"] }],
    },
  });
  const isolatedRows = parsePatchRows(isolatedYaml);
  const isolatedById = new Map(
    isolatedRows
      .filter((row) => typeof row.id === "string")
      .map((row) => [row.id as string, row]),
  );
  assert.ok((DSH_DISABLED_PLUGIN_IDS as readonly string[]).includes("llm-retry"));
  assert.deepEqual(isolatedById.get("llm-retry"), { id: "llm-retry", disabled: true });
  const isolatedInserts = (isolatedRows.find((row) => Array.isArray(row.insert))?.insert ?? []) as Array<
    Record<string, unknown>
  >;
  const isolatedProvider = isolatedInserts.find((item) => item.id === "llm-pi-ai-xingmang");
  assert.deepEqual((isolatedProvider?.config as Record<string, unknown>).retryPolicy, {
    mode: "normal",
    maxRetries: 0,
  });

  const nativeYaml = buildDeepSeekIsolationPatchYaml({
    mode: "native-workspace",
    platform: "win32",
    customProvider: {
      provider: "xingmang-gateway",
      api: "openai-completions",
      baseURL: "http://127.0.0.1:4123/v1",
      apiKeyEnv: "XINGMANG_MODEL_API_KEY",
      models: [
        {
          id: "deepseek-reasoner",
          input: ["text", "image"],
          reasoningEfforts: { off: null, low: "low", high: "high" },
        },
        {
          id: "deepseek-chat",
          input: ["text"],
          reasoningEfforts: false,
        },
      ],
    },
  });
  const nativeRows = parsePatchRows(nativeYaml);
  const nativeById = new Map(
    nativeRows
      .filter((row) => typeof row.id === "string")
      .map((row) => [row.id as string, row]),
  );

  // Disabled in native-workspace: rules, skills, telemetry, official DeepSeek plugins, llm-retry
  for (const blocked of [
    "agent-instructions",
    "skill-filesystem",
    "tool-skill",
    "llm-retry",
    "session-telemetry-otel",
    "otel",
    "deepseek-account",
    "llm-deepseek",
  ]) {
    assert.deepEqual(nativeById.get(blocked), { id: blocked, disabled: true });
  }
  assert.ok((DSH_NATIVE_WORKSPACE_DISABLED_PLUGIN_IDS as readonly string[]).includes("llm-retry"));

  // Native tools must NOT be disabled at root in native-workspace, and tool-registry-native must not be locked to allow:[]
  for (const keepTool of ["tool-fs", "tool-pwsh", "tool-bash", "tool-todo", "plan-mode", "tool-ask-user"]) {
    assert.equal(nativeById.get(keepTool), undefined, `${keepTool} must not be disabled in native-workspace`);
  }
  assert.equal(nativeById.get("tool-registry-native"), undefined);

  const nativeInserts = (nativeRows.find((row) => Array.isArray(row.insert))?.insert ?? []) as Array<
    Record<string, unknown>
  >;
  const providerCfg = (nativeInserts.find((item) => item.id === "llm-pi-ai-xingmang")?.config ??
    {}) as Record<string, unknown>;
  assert.deepEqual(providerCfg.retryPolicy, { mode: "normal", maxRetries: 0 });
  const configuredModels = providerCfg.models as Array<Record<string, unknown>>;
  assert.equal(configuredModels.length, 2);
  assert.deepEqual(configuredModels[0]?.input, ["text", "image"]);
  assert.deepEqual(configuredModels[0]?.reasoningEfforts, { off: null, low: "low", high: "high" });
  assert.equal(configuredModels[1]?.reasoningEfforts, false);

  // Preset checks: native coding tools present; no agent-instructions/skill-filesystem/tool-skill
  const presetXingmang = nativeInserts.find((item) => item.id === `preset-${XINGMANG_DSH_AGENT_PRESET}`);
  const xingmangPlugins = ((presetXingmang?.config as Record<string, unknown>)?.plugins ??
    []) as Array<Record<string, unknown>>;
  const xingmangPluginIds = xingmangPlugins.map((p) => p.id);
  assert.ok(xingmangPluginIds.includes("tool-fs"));
  assert.ok(xingmangPluginIds.includes("tool-pwsh"));
  assert.ok(xingmangPluginIds.includes("tool-ask-user"));
  assert.ok(xingmangPluginIds.includes("tool-todo"));
  assert.ok(xingmangPluginIds.includes("planning"));
  const planningGroup = xingmangPlugins.find((p) => p.id === "planning");
  const planningEntries = (planningGroup?.config ?? []) as Array<Record<string, unknown>>;
  const planModeEntry = planningEntries.find((p) => p.id === "plan-mode");
  assert.ok(planModeEntry, "Expected plan-mode entry inside planning group");
  const planModeCfg = (planModeEntry?.config ?? {}) as Record<string, unknown>;
  assert.deepEqual(Object.keys(planModeCfg), ["section"]);
  assert.equal(typeof planModeCfg.section, "string");
  assert.equal(String(planModeCfg.section).trim().length > 0, true);
  assert.ok(xingmangPluginIds.includes("compaction"));
  assert.equal(xingmangPluginIds.includes("agent-instructions"), false);
  assert.equal(xingmangPluginIds.includes("skill-filesystem"), false);
  assert.equal(xingmangPluginIds.includes("tool-skill"), false);

  // Official stock presets are overridden (enabled, clean plugin list) so official dsh resume still works
  for (const stockId of ["preset-standard", "preset-chat", "preset-ptc", "preset-minimal", "preset-cordis"]) {
    const row = nativeById.get(stockId);
    assert.ok(row, `Expected stock preset override for ${stockId}`);
    assert.equal(row.disabled, false);
    const plugins = ((row.config as Record<string, unknown>).plugins ?? []) as Array<
      Record<string, unknown>
    >;
    assert.equal(plugins.some((p) => p.id === "agent-instructions" || p.id === "skill-filesystem" || p.id === "tool-skill"), false);
  }
});

test("PR 2681-14 & 2681-20: disables goal/schedule wakeup plugins, sets tool-jobs completionDelivery=quiet, and accepts every bundled model reasoning level including max", () => {
  const disabledSet = new Set<string>(DSH_NATIVE_WORKSPACE_DISABLED_PLUGIN_IDS);
  for (const requiredDisabled of ["goal", "goal-round-driver", "command-goal", "tool-goal", "tool-schedule"]) {
    assert.equal(
      disabledSet.has(requiredDisabled),
      true,
      `Expected ${requiredDisabled} in DSH_NATIVE_WORKSPACE_DISABLED_PLUGIN_IDS`,
    );
  }

  const modelsCatalogPath = resolve(VENDOR_ROOT, "..", "..", "bundled-catalog", "deepseek-codex-models", "models.json");
  const catalogRaw = JSON.parse(readFileSync(modelsCatalogPath, "utf8")) as {
    readonly models: Array<{
      readonly slug: string;
      readonly display_name?: string;
      readonly context_window?: number;
      readonly supported_reasoning_levels?: ReadonlyArray<{ readonly effort: string }>;
    }>;
  };
  assert.ok(catalogRaw.models.length > 0, "Expected non-empty bundled DeepSeek model catalog");

  for (const entry of catalogRaw.models) {
    const effortMap: Record<string, string> = {};
    for (const lvl of entry.supported_reasoning_levels ?? []) {
      effortMap[lvl.effort] = lvl.effort;
    }
    assert.equal(Object.hasOwn(effortMap, "max"), true, `Expected bundled model ${entry.slug} to include max effort`);

    for (const lvl of entry.supported_reasoning_levels ?? []) {
      const yaml = buildDeepSeekIsolationPatchYaml({
        mode: "native-workspace",
        platform: "win32",
        customProvider: {
          provider: "xingmang-gateway",
          api: "openai-completions",
          baseURL: "http://127.0.0.1:4123/v1",
          apiKeyEnv: "XINGMANG_MODEL_API_KEY",
          models: [
            {
              id: entry.slug,
              name: entry.display_name ?? entry.slug,
              ...(typeof entry.context_window === "number" ? { contextWindow: entry.context_window } : {}),
              input: ["text", "image"],
              reasoningEfforts: effortMap,
            },
          ],
        },
        defaultModel: {
          provider: "xingmang-gateway",
          model: entry.slug,
        },
      });
      const rows = parsePatchRows(yaml);
      const inserts = (rows.find((r) => Array.isArray(r.insert))?.insert ?? []) as Array<Record<string, unknown>>;
      const providerCfg = (inserts.find((item) => item.id === "llm-pi-ai-xingmang")?.config ?? {}) as Record<string, unknown>;
      const models = (providerCfg.models ?? []) as Array<Record<string, unknown>>;
      assert.equal(models.length, 1);
      const configuredEfforts = (models[0]?.reasoningEfforts ?? {}) as Record<string, unknown>;
      assert.equal(configuredEfforts[lvl.effort], lvl.effort, `Expected ${entry.slug} level ${lvl.effort} preserved`);

      const preset = inserts.find((item) => item.id === `preset-${XINGMANG_DSH_AGENT_PRESET}`);
      const presetPlugins = ((preset?.config as Record<string, unknown>)?.plugins ?? []) as Array<Record<string, unknown>>;
      const pluginIds = presetPlugins.map((p) => p.id);
      assert.equal(pluginIds.includes("tool-schedule"), false);
      assert.equal(pluginIds.includes("command-goal"), false);
      assert.equal(pluginIds.includes("tool-goal"), false);
      const jobsPlugin = presetPlugins.find((p) => p.id === "tool-jobs");
      assert.ok(jobsPlugin, "Expected tool-jobs plugin in native-workspace preset");
      assert.deepEqual(jobsPlugin.config, { completionDelivery: "quiet" });
    }
  }
});

test("PR #2684: vendor/codexhost disables Claude Code implicit retries across transport, inspector, and worker", () => {
  const sdkTransport = readFileSync(
    join(VENDOR_ROOT, "packages", "adapters", "claude-code", "src", "sdk-transport.ts"),
    "utf8",
  );
  const workerSrc = readFileSync(join(VENDOR_ROOT, "runtime", "worker.ts"), "utf8");
  const sdkMatches = sdkTransport.match(/CLAUDE_CODE_MAX_RETRIES:\s*"0"/gu) ?? [];
  const workerMatches = workerSrc.match(/CLAUDE_CODE_MAX_RETRIES:\s*"0"/gu) ?? [];
  const sdkFallbackMatches = sdkTransport.match(/CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK:\s*"1"/gu) ?? [];
  const workerFallbackMatches = workerSrc.match(/CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK:\s*"1"/gu) ?? [];
  assert.equal(sdkMatches.length, 2, "Expected start() and inspector #createQuery() to set CLAUDE_CODE_MAX_RETRIES=\"0\"");
  assert.equal(workerMatches.length, 2, "Expected #handleCheck() and #createClaudeAdapter() to set CLAUDE_CODE_MAX_RETRIES=\"0\"");
  assert.equal(sdkFallbackMatches.length, 2, "Expected start() and inspector #createQuery() to disable nonstreaming fallback");
  assert.equal(workerFallbackMatches.length, 2, "Expected #handleCheck() and #createClaudeAdapter() to disable nonstreaming fallback");
});
