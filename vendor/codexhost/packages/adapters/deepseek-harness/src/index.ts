import { packageMetadata as harnessAdapter } from "@codexhost/harness-adapter";
import { WORKSPACE_CONTRACT_VERSION } from "@codexhost/shared-contracts";

export { DeepSeekHarnessAdapter } from "./deepseek-harness-adapter.js";
export type {
  DeepSeekHarnessAdapterDependencies,
  DeepSeekHarnessAdapterOptions,
} from "./deepseek-harness-adapter.js";
export type { DeepSeekChildProcessEvent } from "./generation-selector.js";
export {
  DEFAULT_DSH_MCP_TOOL_CALL_TIMEOUT_MS,
  DSH_DISABLED_PLUGIN_IDS,
  DSH_OFFICIAL_PLUGIN_IDS,
  XINGMANG_DSH_AGENT_PRESET,
  XINGMANG_DSH_PATCH_FILENAME,
  buildDeepSeekIsolationPatchYaml,
  cleanupStaleDeepSeekIsolationPatches,
  cleanupStaleDeepSeekIsolationPatchesInDir,
  prepareDeepSeekIsolation,
} from "./xingmang-isolation.js";
export type {
  DeepSeekCompactionOptions,
  DeepSeekCustomProviderConfig,
  DeepSeekIsolationHandle,
  DeepSeekIsolationOptions,
  DeepSeekMcpServerConfig,
} from "./xingmang-isolation.js";

export const packageMetadata = {
  name: "@codexhost/adapter-deepseek-harness",
  contractVersion: WORKSPACE_CONTRACT_VERSION,
  adapterContract: harnessAdapter.name,
} as const;
