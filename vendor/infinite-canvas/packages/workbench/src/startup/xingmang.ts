// XINGMANG-HOOK: 2623-1 Xingmang standalone canvas startup without local Express HTTP adapters
import type { PluginAdapter } from "@infinite-canvas/shared/plugins";
import type { StorageAdapter } from "@infinite-canvas/shared/storage";
import { initializeChannels, type ChannelAdapter } from "../services/channels/runtime";
import { initializeModels } from "../services/api/models/runtime";
import type { ModelAdapter } from "../services/api/models/types";
import { initializeNetwork, type NetworkAdapter } from "../services/network/runtime";
import { initializePlugins } from "../services/plugins/runtime";
import { createBrowserStorage } from "../services/storage/browser";
import { initializeStorage } from "../services/storage/runtime";
import { createBrowserStorageInspection } from "../services/storage-inspection/browser";
import { initializeStorageInspection, type StorageInspectionAdapter } from "../services/storage-inspection/runtime";
import { createBrowserWorkspaceConfig } from "../services/workspace-config/browser";
import { initializeWorkspaceConfig, type WorkspaceConfigAdapter } from "../services/workspace-config/runtime";
import { loadWorkspaceConfig } from "../stores/use-workspace-config-store";

export const XINGMANG_ADAPTER_UNAVAILABLE_MESSAGE = "星芒宿主桥暂未接入，该能力当前暂时不可用。";

export type XingmangAdapters = {
    storage: StorageAdapter;
    storageInspection: StorageInspectionAdapter;
    workspaceConfig: WorkspaceConfigAdapter;
    network: NetworkAdapter;
    channels: ChannelAdapter;
    models: ModelAdapter;
    plugins: PluginAdapter;
};

function unavailable<T = never>(): Promise<T> {
    return Promise.reject(new Error(XINGMANG_ADAPTER_UNAVAILABLE_MESSAGE));
}

export function createXingmangUnavailableAdapters(): Pick<XingmangAdapters, "network" | "channels" | "models" | "plugins"> {
    return {
        network: {
            kind: "browser",
            url: (target) => target,
        },
        channels: {
            load: () => unavailable(),
            save: () => unavailable(),
            listModels: () => unavailable(),
        },
        models: {
            generateImages: () => unavailable(),
            generateText: () => unavailable(),
            generateAudio: () => unavailable(),
            createVideoTask: () => unavailable(),
            queryVideoTask: () => unavailable(),
            fetchText: () => unavailable(),
        },
        plugins: {
            list: () => unavailable(),
            config: () => unavailable(),
            inspectPackage: () => unavailable(),
            installPackage: () => unavailable(),
            remove: () => unavailable(),
            enable: () => unavailable(),
            source: () => unavailable(),
            asset: () => unavailable(),
        },
    };
}

export async function startXingmang(overrides: Partial<XingmangAdapters> = {}): Promise<void> {
    const defaults = createXingmangUnavailableAdapters();
    initializeStorage(overrides.storage ?? createBrowserStorage());
    initializeStorageInspection(overrides.storageInspection ?? createBrowserStorageInspection());
    initializeWorkspaceConfig(overrides.workspaceConfig ?? createBrowserWorkspaceConfig());
    initializeNetwork(overrides.network ?? defaults.network);
    initializeChannels(overrides.channels ?? defaults.channels);
    initializeModels(overrides.models ?? defaults.models);
    initializePlugins(overrides.plugins ?? defaults.plugins);
    await loadWorkspaceConfig();
}
