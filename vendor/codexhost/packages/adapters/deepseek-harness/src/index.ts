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
  DSH_NATIVE_WORKSPACE_DISABLED_PLUGIN_IDS,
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
  DeepSeekCustomProviderModel,
  DeepSeekIsolationHandle,
  DeepSeekIsolationMode,
  DeepSeekIsolationOptions,
  DeepSeekMcpServerConfig,
} from "./xingmang-isolation.js";
export { ModernHarnessSession } from "./modern/session.js";
export type { ModernHarnessSessionOptions, ModernSessionControl } from "./modern/session.js";
export { ModernEventGateway } from "./modern/event-gateway.js";
export type {
  ModernApprovalDelivery,
  ModernEventDelivery,
  ModernEventGatewayOptions,
  ModernEventRemote,
  ModernEventSink,
  ModernQuestionAnswer,
  ModernQuestionDelivery,
} from "./modern/event-gateway.js";
export type { ModernJournal, ModernJournalLiveItem } from "./modern/journal.js";
export type { ModernModelCatalogSnapshot } from "./modern/catalog.js";
export { normalizeDeepSeekModelCatalog } from "./model-catalog.js";
export type { DeepSeekModelProviderGroup, DeepSeekModelSelection } from "./model-catalog.js";
export { DEEPSEEK_V4_PROFILE } from "./profiles/profile.js";

export const packageMetadata = {
  name: "@codexhost/adapter-deepseek-harness",
  contractVersion: WORKSPACE_CONTRACT_VERSION,
  adapterContract: harnessAdapter.name,
} as const;
