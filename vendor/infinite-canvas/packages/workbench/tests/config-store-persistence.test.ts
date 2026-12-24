import assert from "node:assert/strict";
import test from "node:test";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import { initializeStorage, storage } from "../src/services/storage/runtime";

function createMemoryCollection(): StorageCollection {
    const map = new Map<string, unknown>();
    return {
        getItem: async <T>(key: string) => (map.has(key) ? (map.get(key) as T) : null),
        setItem: async <T>(key: string, value: T) => {
            map.set(key, value);
            return value;
        },
        removeItem: async (key: string) => {
            map.delete(key);
        },
        clear: async () => {
            map.clear();
        },
        iterate: async <T, R>(iterator: (value: T, key: string, index: number) => R) => {
            let index = 0;
            for (const [key, value] of map.entries()) {
                const result = iterator(value as T, key, index++);
                if (result !== undefined) return result;
            }
            return undefined;
        },
    };
}

function ensureStorageInitialized() {
    if (storage) return;
    const collections = new Map<string, StorageCollection>();
    const domain = (prefix: string) => {
        if (!collections.has(prefix)) collections.set(prefix, createMemoryCollection());
        return collections.get(prefix)!;
    };
    const chatsCollection = createMemoryCollection();
    const worksCollection = createMemoryCollection();
    const adapter: StorageAdapter = {
        kind: "browser",
        state: createMemoryCollection(),
        projects: createMemoryCollection(),
        works: Object.assign(worksCollection, {
            create: async () => true,
            syncRecords: async () => [],
            compareSync: async () => true,
        }),
        preferences: createMemoryCollection(),
        images: createMemoryCollection(),
        previews: createMemoryCollection(),
        media: createMemoryCollection(),
        imageRecords: createMemoryCollection(),
        videoRecords: createMemoryCollection(),
        audioRecords: createMemoryCollection(),
        agentRecords: createMemoryCollection(),
        chats: Object.assign(chatsCollection, {
            syncRecords: async () => [],
            compareSync: async () => true,
            deleteThread: async () => {},
        }),
        installArchive: async () => {},
        editAssetLibrary: async () => {},
        comparePluginSyncData: async () => true,
        pluginFiles: (pluginId: string) => domain(`files:${pluginId}`),
        pluginData: (pluginId: string) => domain(`data:${pluginId}`),
    };
    initializeStorage(adapter);
}

function installMemoryLocalStorage() {
    const store = new Map<string, string>();
    const mockStorage: Storage = {
        get length() {
            return store.size;
        },
        clear() {
            store.clear();
        },
        getItem(key: string) {
            return store.has(key) ? store.get(key)! : null;
        },
        key(index: number) {
            return Array.from(store.keys())[index] ?? null;
        },
        removeItem(key: string) {
            store.delete(key);
        },
        setItem(key: string, value: string) {
            store.set(key, String(value));
        },
    };
    Object.defineProperty(globalThis, "localStorage", {
        value: mockStorage,
        configurable: true,
        writable: true,
    });
    return mockStorage;
}

test("useConfigStore 读写双端只保留非敏感偏好白名单并剥离脏字段（2623-2，version=3）", async (t) => {
    ensureStorageInitialized();
    const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const mockStorage = installMemoryLocalStorage();
    t.after(() => {
        if (previousDescriptor) {
            Object.defineProperty(globalThis, "localStorage", previousDescriptor);
        } else {
            delete (globalThis as { localStorage?: Storage }).localStorage;
        }
    });

    const { CONFIG_STORE_KEY, defaultConfig, pickPersistedConfigPreferences, useConfigStore } = await import("../src/stores/use-config-store");

    const dirtyStored = {
        state: {
            config: {
                channelMode: "remote",
                channels: [{
                    id: "c1",
                    name: "evil",
                    baseUrl: "https://relay.invalid",
                    groups: [{ id: "g1", name: "g1", apiKey: "sk-leaked-in-channel", models: [] }],
                }],
                models: ["gpt-4o", "claude-sonnet-4-6"],
                apiKey: "sk-legacy-top-level",
                baseUrl: "https://legacy-relay.invalid",
                proxyUrl: "http://127.0.0.1:7890",
                s3Endpoint: "https://s3.invalid",
                token: "tok-leaked",
                videoSeconds: "10",
                size: "3:4",
                autoFocusOnSelect: true,
                reasoningEffort: "high",
                agentSettings: {
                    contextWindow: 64000,
                    reasoningEffort: "medium",
                    autoCompact: true,
                    apiKey: "sk-nested-agent-leak",
                },
            },
        },
        version: 3,
    };

    const picked = pickPersistedConfigPreferences(dirtyStored.state.config);
    assert.deepEqual(picked, {
        videoSeconds: "10",
        size: "3:4",
        autoFocusOnSelect: true,
        reasoningEffort: "high",
        agentSettings: {
            contextWindow: 64000,
            reasoningEffort: "medium",
            autoCompact: true,
        },
    });

    mockStorage.setItem(CONFIG_STORE_KEY, JSON.stringify(dirtyStored));
    await useConfigStore.persist.rehydrate();

    const loaded = useConfigStore.getState().config as Record<string, unknown>;
    assert.equal(loaded.channelMode, "local");
    assert.deepEqual(loaded.channels, []);
    assert.deepEqual(loaded.models, []);
    for (const forbidden of ["apiKey", "baseUrl", "proxyUrl", "s3Endpoint", "token"]) {
        assert.equal(forbidden in loaded, false, `rehydrated config must not contain ${forbidden}`);
    }
    assert.equal(loaded.videoSeconds, "10");
    assert.equal(loaded.size, "3:4");
    assert.equal(loaded.autoFocusOnSelect, true);
    assert.equal(loaded.reasoningEffort, "high");
    assert.deepEqual(loaded.agentSettings, {
        contextWindow: 64000,
        reasoningEffort: "medium",
        autoCompact: true,
    });

    useConfigStore.getState().updateConfig("size", "16:9");
    const rawSaved = mockStorage.getItem(CONFIG_STORE_KEY);
    assert.ok(rawSaved);
    assert.equal(rawSaved.includes("sk-"), false);
    assert.equal(rawSaved.includes("relay.invalid"), false);
    assert.equal(rawSaved.includes("proxyUrl"), false);
    assert.equal(rawSaved.includes("s3Endpoint"), false);
    assert.equal(rawSaved.includes("tok-leaked"), false);

    const parsedSaved = JSON.parse(rawSaved) as { state: { config: Record<string, unknown> }; version: number };
    assert.equal(parsedSaved.version, 3);
    for (const stripped of ["channels", "models", "channelMode", "apiKey", "baseUrl", "proxyUrl", "s3Endpoint", "token"]) {
        assert.equal(stripped in parsedSaved.state.config, false, `persisted config must not store ${stripped}`);
    }
    assert.equal(parsedSaved.state.config.size, "16:9");
    assert.equal(parsedSaved.state.config.videoSeconds, "10");
    assert.equal(parsedSaved.state.config.autoFocusOnSelect, true);

    useConfigStore.setState({ config: { ...defaultConfig } });
    // setState 会同步触发 persist 写回 defaultConfig，故显式放回落盘快照以模拟页面刷新后重读。
    mockStorage.setItem(CONFIG_STORE_KEY, rawSaved);
    await useConfigStore.persist.rehydrate();
    assert.equal(useConfigStore.getState().config.size, "16:9");
    assert.equal(useConfigStore.getState().config.videoSeconds, "10");
    assert.equal(useConfigStore.getState().config.autoFocusOnSelect, true);
    assert.deepEqual(useConfigStore.getState().config.channels, []);
    assert.deepEqual(useConfigStore.getState().config.models, []);
});
