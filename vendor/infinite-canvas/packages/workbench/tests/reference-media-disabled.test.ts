import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { executeModel, type SavedCallScripts } from "@infinite-canvas/model-runtime/execute";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { ModelExecutionError, PUBLIC_URL_REFERENCE_DISABLED_MESSAGE, getReferenceMediaUnavailableReason } from "@infinite-canvas/shared/model-http";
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

test("getReferenceMediaUnavailableReason 覆盖全部 6 个外链脚本与豁免场景（2623-3）", () => {
    assert.ok(getReferenceMediaUnavailableReason({ scriptId: "wan-video", model: "wan2.1-kf2v-plus" }));
    assert.ok(getReferenceMediaUnavailableReason({ scriptId: "wan-video", model: "wan2.2-s2v" }));
    assert.equal(getReferenceMediaUnavailableReason({ scriptId: "wan-video", model: "wan2.6-t2v", videoMode: "frames", imageCount: 0 }), null);
    assert.equal(getReferenceMediaUnavailableReason({ scriptId: "wan-video", model: "wan2.6-t2v", videoMode: "frames", imageCount: 1 }), PUBLIC_URL_REFERENCE_DISABLED_MESSAGE);
    assert.equal(getReferenceMediaUnavailableReason({ scriptId: "wan-video", model: "wan2.6-t2v", videoMode: "reference", imageCount: 0 }), PUBLIC_URL_REFERENCE_DISABLED_MESSAGE);

    for (const scriptId of ["kling-video", "hailuo-video", "vidu-video"] as const) {
        assert.equal(getReferenceMediaUnavailableReason({ scriptId, videoMode: "frames", imageCount: 0 }), null);
        assert.equal(getReferenceMediaUnavailableReason({ scriptId, videoMode: "frames", imageCount: 1 }), PUBLIC_URL_REFERENCE_DISABLED_MESSAGE);
        assert.equal(getReferenceMediaUnavailableReason({ scriptId, videoMode: "reference", imageCount: 0 }), PUBLIC_URL_REFERENCE_DISABLED_MESSAGE);
    }

    assert.equal(getReferenceMediaUnavailableReason({ scriptId: "agnes-video", videoMode: "frames" }), null);
    assert.equal(getReferenceMediaUnavailableReason({ scriptId: "agnes-video", videoMode: "frames", imageCount: 1 }), PUBLIC_URL_REFERENCE_DISABLED_MESSAGE);
    assert.equal(getReferenceMediaUnavailableReason({ scriptId: "agnes-video", videoMode: "frames", audioCount: 1 }), PUBLIC_URL_REFERENCE_DISABLED_MESSAGE);
    assert.equal(getReferenceMediaUnavailableReason({ scriptId: "agnes-video", videoMode: "reference" }), PUBLIC_URL_REFERENCE_DISABLED_MESSAGE);

    assert.equal(getReferenceMediaUnavailableReason({
        scriptId: "seedance-video",
        videoMode: "reference",
        images: [{ storageKey: "images:local-1" }],
        audios: [{ storageKey: "media:local-audio-1" }],
        videos: [{ url: "asset:ark-video-123" }],
    }), null);
    assert.ok(getReferenceMediaUnavailableReason({
        scriptId: "seedance-video",
        images: [{ url: "https://example.com/ref.png" }],
    }));
    assert.ok(getReferenceMediaUnavailableReason({
        scriptId: "seedance-video",
        videos: [{ storageKey: "media:local-video-1" }],
    }));

    for (const scriptId of ["openai-video", "gemini-video", "xai-video", "grok2api-video"] as const) {
        assert.equal(getReferenceMediaUnavailableReason({ scriptId, videoMode: "reference", imageCount: 2 }), null);
    }
});

test("真实 createBrowserScriptHost + executeModel 对参考素材外链零出网报错，纯文生正常送达（2623-3）", async (t) => {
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

    for (const [scriptId, model] of [
        ["kling-video", "kling-v2-1"],
        ["hailuo-video", "MiniMax-Hailuo-02"],
        ["vidu-video", "viduq1"],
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
                    inputs: async () => ({
                        images: ["blob:http://127.0.0.1/local-frame-1"],
                        videos: [],
                        audios: [],
                    }),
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
