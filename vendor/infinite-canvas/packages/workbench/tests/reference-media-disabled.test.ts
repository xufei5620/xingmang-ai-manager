import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { executeModel, type SavedCallScripts } from "@infinite-canvas/model-runtime/execute";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import { initializeNetwork, network } from "../src/services/network/runtime";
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

function ensureRuntimesInitialized() {
    if (!storage) {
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
    if (!network) {
        initializeNetwork({ kind: "browser", url: (url) => url });
    }
}

function builtinScriptsState(): SavedCallScripts {
    return {
        scripts: [],
        removedBuiltinIds: [],
        pluginScripts: [],
    };
}

function findBuiltinScript(id: string) {
    const script = builtinCallScripts.find((item) => item.id === id);
    assert.ok(script, `missing builtin script ${id}`);
    return script.source;
}

test("真实 createBrowserScriptHost + executeModel 对全部 6 个外链视频脚本带参考素材零出网报错，纯文生正常送达（2623-3）", async (t) => {
    ensureRuntimesInitialized();
    const { createBrowserScriptHost } = await import("../src/services/api/model-plugin");

    let httpHits = 0;
    const server = http.createServer((_req, res) => {
        httpHits += 1;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: 0, data: { task_id: "kling-t2v-ok" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    let fetchHits = 0;
    t.mock.method(globalThis, "fetch", async () => {
        fetchHits += 1;
        throw new Error("UNEXPECTED_FETCH_IN_REFERENCE_MEDIA_TEST");
    });

    const scripts = builtinScriptsState();

    for (const [scriptId, model, media] of [
        ["wan-video", "wan2.6-i2v", { images: ["blob:http://127.0.0.1/local-frame-1"], videos: [], audios: [] }],
        ["kling-video", "kling-v2-1", { images: ["blob:http://127.0.0.1/local-frame-1"], videos: [], audios: [] }],
        ["hailuo-video", "MiniMax-Hailuo-02", { images: ["blob:http://127.0.0.1/local-frame-1"], videos: [], audios: [] }],
        ["vidu-video", "viduq1", { images: ["blob:http://127.0.0.1/local-frame-1"], videos: [], audios: [] }],
        ["agnes-video", "agnes-video-1", { images: ["blob:http://127.0.0.1/local-frame-1"], videos: [], audios: [] }],
        ["seedance-video", "doubao-seedance-1-5-pro", { images: ["https://example.com/ref.png"], videos: [], audios: [] }],
        ["seedance-video", "doubao-seedance-1-5-pro", { images: [], videos: ["blob:http://127.0.0.1/local-video-1"], audios: [] }],
    ] as const) {
        await assert.rejects(
            () => executeModel(
                {
                    action: "video",
                    call: { scriptId, script: findBuiltinScript(scriptId) },
                    config: {
                        model,
                        baseUrl,
                        apiKey: "test-key",
                        systemPrompt: "",
                        reasoningEffort: "auto",
                    },
                    scripts,
                    prompt: "a test video prompt",
                    options: {
                        seconds: "5",
                        size: "1280x720",
                        resolution: "720p",
                        ratio: "16:9",
                        generateAudio: false,
                        watermark: false,
                        mode: "frames",
                    },
                    inputs: async () => media,
                },
                createBrowserScriptHost(),
            ),
            (error) => {
                assert.ok(error instanceof ModelExecutionError);
                assert.equal(error.code, "SCRIPT_STORAGE_REQUIRED");
                assert.equal(error.message.includes("S3"), false);
                assert.equal(error.message.includes("对象存储"), false);
                assert.equal(error.message.includes("请改用公开链接"), false);
                return true;
            },
        );
    }

    assert.equal(httpHits, 0);
    assert.equal(fetchHits, 0);

    const textToVideoResult = await executeModel(
        {
            action: "video",
            call: { scriptId: "kling-video", script: findBuiltinScript("kling-video") },
            config: {
                model: "kling-v2-1",
                baseUrl,
                apiKey: "test-key",
                systemPrompt: "",
                reasoningEffort: "auto",
            },
            scripts,
            prompt: "pure text to video",
            options: {
                seconds: "5",
                size: "1280x720",
                resolution: "720p",
                ratio: "16:9",
                generateAudio: false,
                watermark: false,
                mode: "frames",
            },
            inputs: async () => ({
                images: [],
                videos: [],
                audios: [],
            }),
        },
        createBrowserScriptHost(),
    );

    assert.deepEqual(textToVideoResult, { id: "text2video/kling-t2v-ok" });
    assert.equal(httpHits, 1);
    assert.equal(fetchHits, 0);
});
