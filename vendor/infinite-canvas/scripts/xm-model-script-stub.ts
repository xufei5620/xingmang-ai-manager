// XINGMANG-HOOK: M0-12a disable dynamic model script execution for Xingmang 1.0 (I15)
import { ModelExecutionError } from "../packages/shared/src/model-http.ts";
import type { ModelCallUpstream } from "../packages/shared/src/model-calls.ts";
import type { ModelExecutionConfig } from "../packages/shared/src/model-execution.ts";
import type { ModelCapability } from "../packages/shared/src/models.ts";

export type PluginHttpOptions = {
    headers?: Record<string, string>;
    params?: Record<string, unknown>;
    responseType?: "json" | "blob" | "text" | "arraybuffer";
};

export type PluginHttp = {
    url: (path: string) => string;
    post: (path: string, body?: unknown, options?: PluginHttpOptions) => Promise<unknown>;
    get: (path: string, options?: PluginHttpOptions) => Promise<unknown>;
};

export type PluginPollOptions = { intervalMs?: number; timeoutMs?: number };

export type ScriptArgs = {
    capability: ModelCapability;
    script: string;
    config: ModelExecutionConfig;
    prompt?: string;
    images?: string[];
    videos?: string[];
    audios?: string[];
    messages?: unknown[];
    tools?: unknown;
    options?: Record<string, unknown>;
    signal?: AbortSignal;
    onDelta?: (text: string) => void;
    onUpstream?: (entry: ModelCallUpstream) => void;
    taskId?: string;
};

export type ScriptHost = {
    mapUrl: (url: string) => string;
    toBlob: (source: string | Blob) => Promise<Blob>;
    toDataUrl: (source: string | Blob) => Promise<string>;
    toPublicUrl: (source: string | Blob) => Promise<string>;
    runTextAgent?: (protocol: string, settings?: Record<string, unknown>) => Promise<unknown>;
    proxied?: (url: string) => boolean;
};

const VERSIONED_API_PATH = /\/v\d+(?:(?:alpha|beta)\d*)?$/i;

export function buildModelApiUrl(baseUrl: string, path: string) {
    const base = baseUrl.replace(/\/+$/, "");
    const pathname = base.replace(/^https?:\/\/[^/]+/i, "");
    return `${VERSIONED_API_PATH.test(pathname) ? base : `${base}/v1`}${path}`;
}

export async function runScript<T = unknown>(_args: ScriptArgs, _host: ScriptHost): Promise<T> {
    throw new ModelExecutionError("MODEL_FAILED", "Dynamic model script execution is disabled in Xingmang 1.0");
}

export function normalizePluginImages(result: unknown): string[] {
    const items = Array.isArray(result) ? result : [result];
    const urls = items
        .map((item) => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object") {
                const record = item as Record<string, unknown>;
                if (typeof record.dataUrl === "string") return record.dataUrl;
                if (typeof record.url === "string") return record.url;
                if (typeof record.b64_json === "string") return `data:image/png;base64,${record.b64_json}`;
            }
            return "";
        })
        .filter(Boolean);
    if (!urls.length) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    return urls;
}
