import assert from "node:assert/strict";
import test from "node:test";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import type { StorageInspectionAdapter } from "../src/services/storage-inspection/runtime";
import type { WorkspaceConfigAdapter } from "../src/services/workspace-config/runtime";
import { createXingmangUnavailableAdapters, startXingmang, XINGMANG_ADAPTER_UNAVAILABLE_MESSAGE } from "../src/startup/xingmang";
import { network } from "../src/services/network/runtime";
import { channels } from "../src/services/channels/runtime";
import { models } from "../src/services/api/models/runtime";
import { plugins } from "../src/services/plugins/runtime";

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

function createMemoryStorageAdapter(): StorageAdapter {
    const collections = new Map<string, StorageCollection>();
    const domain = (prefix: string) => {
        if (!collections.has(prefix)) collections.set(prefix, createMemoryCollection());
        return collections.get(prefix)!;
    };
    const chatsCollection = createMemoryCollection();
    const worksCollection = createMemoryCollection();
    return {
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
}

function createNoopStorageInspection(): StorageInspectionAdapter {
    return {
        usage: async () => ({}),
        entries: async () => [],
        references: async () => ({}),
        read: async () => null,
        preview: async () => new Blob(),
        cleanup: async () => ({}),
    } as unknown as StorageInspectionAdapter;
}

function createMemoryWorkspaceConfig(): WorkspaceConfigAdapter {
    let current = {};
    return {
        load: async () => current,
        save: async (config) => {
            current = config;
        },
        update: async () => true,
    };
}

test("startXingmang 零 fetch 启动且未接入宿主适配器显式报不可用，并校验提示词停用（2623-1 & 2623-5）", async (t) => {
    let fetchCount = 0;
    t.mock.method(globalThis, "fetch", async () => {
        fetchCount += 1;
        throw new Error("UNEXPECTED_FETCH_IN_XINGMANG_STARTUP");
    });

    await startXingmang({
        storage: createMemoryStorageAdapter(),
        storageInspection: createNoopStorageInspection(),
        workspaceConfig: createMemoryWorkspaceConfig(),
    });

    assert.equal(fetchCount, 0);
    assert.equal(network.kind, "browser");
    assert.equal(network.url("https://example.com/v1/images"), "https://example.com/v1/images");

    const dummyChannel = { id: "c1", name: "c1", baseUrl: "https://example.com", groups: [] };
    const dummyGroup = { id: "g1", name: "g1", apiKey: "", models: [] };
    const dummyCall = {
        groupId: "g1",
        scriptId: "openai-text",
        script: "",
        model: "gpt-4o",
        baseUrl: "https://example.com",
        apiKey: "",
        systemPrompt: "",
        reasoningEffort: "auto" as const,
    };

    const unhooked = createXingmangUnavailableAdapters();
    for (const op of [
        () => unhooked.channels.load(),
        () => unhooked.channels.save([]),
        () => unhooked.channels.listModels(dummyChannel, dummyGroup, "openai"),
        () => channels.load(),
        () => channels.save([]),
        () => channels.listModels(dummyChannel, dummyGroup, "openai"),
        () => models.generateImages({ call: dummyCall, prompt: "hi", images: [], options: { count: 1 } }),
        () => models.generateText({ call: dummyCall, messages: [] }, { onEvent: () => {} }),
        () => models.generateAudio({ call: dummyCall, prompt: "hi", options: { voice: "alloy", format: "mp3", speed: "1", instructions: "" } }),
        () => models.createVideoTask({ call: dummyCall, prompt: "hi", images: [], options: { seconds: "5", size: "1280x720", resolution: "720p", ratio: "16:9", generateAudio: true, watermark: false, mode: "frames" } }),
        () => models.queryVideoTask({ call: dummyCall, taskId: "task-1" }),
        () => models.fetchText(dummyCall, "responses", "https://example.com/v1/responses"),
        () => plugins.list(),
        () => plugins.config(),
        () => plugins.inspectPackage(new Uint8Array()),
        () => plugins.installPackage(new Uint8Array()),
        () => plugins.remove("demo"),
        () => plugins.enable("demo", false),
        () => plugins.source("demo", "1.0.0"),
        () => plugins.asset("demo", "1.0.0", "readme"),
    ]) {
        await assert.rejects(op, (error) => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, XINGMANG_ADAPTER_UNAVAILABLE_MESSAGE);
            assert.match(error.message, /暂时不能用/);
            return true;
        });
    }

    const { PROMPTS_ENABLED, PROMPTS_UNAVAILABLE_MESSAGE, fetchPrompts } = await import("../src/services/api/prompts");
    const { createAgentSystemPrompt, createCreateAgentTools } = await import("../src/pages/create/create-agent-tools");
    const { isSiteTool, runSiteTool, SITE_TOOL_NAMES } = await import("../src/lib/agent/agent-site-tools");
    const { createCanvasTools, executeCanvasTool } = await import("../src/lib/agent/canvas-tools");

    assert.equal(PROMPTS_ENABLED, false);
    const agentTools = createCreateAgentTools();
    assert.equal(Object.hasOwn(agentTools, "search_prompts"), false);
    assert.equal(createAgentSystemPrompt.includes("search_prompts"), false);

    assert.equal((SITE_TOOL_NAMES as readonly string[]).includes("prompts_search"), false);
    assert.equal(isSiteTool("prompts_search"), false);

    const canvasTools = await createCanvasTools("project-1");
    assert.equal(Object.hasOwn(canvasTools, "prompts_search"), false);

    await assert.rejects(
        () => runSiteTool("prompts_search", { keyword: "test" }),
        (error) => error instanceof Error && error.message === PROMPTS_UNAVAILABLE_MESSAGE,
    );

    await assert.rejects(
        () => executeCanvasTool("prompts_search", { keyword: "test" }, "project-1"),
        (error) => error instanceof Error && error.message === "CANVAS_CHANGED",
    );

    const list = await fetchPrompts();
    assert.deepEqual(list, { items: [], tags: [], categories: [], total: 0 });
    assert.equal(fetchCount, 0);
});
