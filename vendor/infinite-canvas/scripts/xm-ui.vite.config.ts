// XINGMANG-HOOK: M0-12a Vite build config wrapper enforcing dynamic script isolation (I15)
import path from "node:path";
import { fileURLToPath } from "node:url";
import baseConfig from "../apps/cli/ui/vite.config";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const stubPath = path.resolve(scriptDir, "xm-model-script-stub.ts");
const modelRuntimeSrcDir = path.resolve(scriptDir, "../packages/model-runtime/src");

function xmDisableDynamicModelScript() {
    let scriptStubResolveCount = 0;
    return {
        name: "xm-disable-dynamic-model-script",
        enforce: "pre" as const,
        buildStart() {
            scriptStubResolveCount = 0;
        },
        resolveId(source: string, importer?: string) {
            const normalizedSource = source.replaceAll("\\", "/");
            if (
                normalizedSource === "@infinite-canvas/model-runtime/script" ||
                normalizedSource === "@infinite-canvas/model-runtime/src/script" ||
                normalizedSource === "@infinite-canvas/model-runtime/src/script.ts" ||
                normalizedSource === "@infinite-canvas/model-runtime/src/script.js" ||
                normalizedSource.endsWith("/packages/model-runtime/src/script.ts") ||
                normalizedSource.endsWith("/packages/model-runtime/src/script.js") ||
                normalizedSource.endsWith("/packages/model-runtime/src/script")
            ) {
                scriptStubResolveCount += 1;
                return stubPath;
            }
            if (importer) {
                const cleanImporter = path.resolve(importer.split("?")[0]);
                const relToRuntime = path.relative(modelRuntimeSrcDir, cleanImporter);
                const inModelRuntimeSrc =
                    relToRuntime.length > 0 &&
                    !relToRuntime.startsWith("..") &&
                    !path.isAbsolute(relToRuntime);
                if (
                    inModelRuntimeSrc &&
                    (normalizedSource === "./script" ||
                        normalizedSource === "./script.js" ||
                        normalizedSource === "./script.ts" ||
                        normalizedSource === "../src/script" ||
                        normalizedSource === "../src/script.js" ||
                        normalizedSource === "../src/script.ts")
                ) {
                    scriptStubResolveCount += 1;
                    return stubPath;
                }
            }
            return null;
        },
        buildEnd(error?: unknown) {
            if (error) return;
            if (scriptStubResolveCount < 1) {
                this.error(
                    `xm-disable-dynamic-model-script expected >= 1 stub resolution, got ${scriptStubResolveCount}`,
                );
            }
        },
    };
}

const PLUGIN_RUNTIME_IMPORT_RE =
    /const url = typeof source === "string" \? URL\.createObjectURL\(new Blob\(\[source\], \{ type: "text\/javascript" \}\)\) : await openClientFiles\(source, scope\);\s+let plugin: CanvasPlugin;\s+try \{ plugin = \(await import\(\/\* @vite-ignore \*\/ url\)\)\.default; \}\s+finally \{ if \(typeof source === "string"\) URL\.revokeObjectURL\(url\); \}/g;

const REACT_ROUTER_ROUTE_MODULE_IMPORT_RE =
    /try \{\s*let routeModule = await import\(\s*\/\* @vite-ignore \*\/\s*\/\* webpackIgnore: true \*\/\s*route\.module\s*\);\s*routeModulesCache\[route\.id\] = routeModule;\s*return routeModule;\s*\} catch \(error\) \{[\s\S]*?window\.location\.reload\(\);\s*return new Promise\(\(\) => \{\s*\}\);\s*\}/g;

const REACT_ROUTER_CLIENT_LOADER_IMPORT_RE =
    /await import\(\s*\/\* @vite-ignore \*\/\s*\/\* webpackIgnore: true \*\/\s*route\.clientLoaderModule\s*\)/g;

const REACT_ROUTER_CLIENT_ACTION_IMPORT_RE =
    /import\(\s*\/\* @vite-ignore \*\/\s*\/\* webpackIgnore: true \*\/\s*route\.clientActionModule\s*\)/g;

const REACT_ROUTER_CLIENT_MIDDLEWARE_IMPORT_RE =
    /await import\(\s*\/\* @vite-ignore \*\/\s*\/\* webpackIgnore: true \*\/\s*route\.clientMiddlewareModule\s*\)/g;

function xmDisableDynamicImports() {
    let pluginRuntimeReplaceCount = 0;
    let reactRouterReplaceCount = 0;
    return {
        name: "xm-disable-dynamic-imports",
        enforce: "pre" as const,
        buildStart() {
            pluginRuntimeReplaceCount = 0;
            reactRouterReplaceCount = 0;
        },
        transform(code: string, id: string) {
            const cleanId = id.split("?")[0].replaceAll("\\", "/");
            if (cleanId.endsWith("/packages/workbench/src/lib/plugins/runtime.ts")) {
                const matches = code.match(PLUGIN_RUNTIME_IMPORT_RE) ?? [];
                if (matches.length !== 1) {
                    this.error(
                        `xm-disable-dynamic-imports expected 1 importPlugin target in ${cleanId}, found ${matches.length}`,
                    );
                }
                pluginRuntimeReplaceCount += matches.length;
                const replaced = code.replace(
                    PLUGIN_RUNTIME_IMPORT_RE,
                    'void source;\n    const plugin: CanvasPlugin = await Promise.reject(new Error("Dynamic plugin import is disabled in Xingmang 1.0"));',
                );
                return { code: replaced, map: null };
            }
            if (cleanId.includes("/node_modules/") && cleanId.includes("/react-router/")) {
                const routeMatches = code.match(REACT_ROUTER_ROUTE_MODULE_IMPORT_RE) ?? [];
                let updated = code;
                let changed = false;
                if (routeMatches.length > 0) {
                    reactRouterReplaceCount += routeMatches.length;
                    updated = updated.replace(
                        REACT_ROUTER_ROUTE_MODULE_IMPORT_RE,
                        'throw new Error("Dynamic react-router route.module import is disabled in Xingmang 1.0");',
                    );
                    changed = true;
                }
                if (REACT_ROUTER_CLIENT_LOADER_IMPORT_RE.test(updated)) {
                    REACT_ROUTER_CLIENT_LOADER_IMPORT_RE.lastIndex = 0;
                    updated = updated.replace(
                        REACT_ROUTER_CLIENT_LOADER_IMPORT_RE,
                        'await Promise.reject(new Error("Dynamic react-router clientLoaderModule import is disabled in Xingmang 1.0"))',
                    );
                    changed = true;
                }
                if (REACT_ROUTER_CLIENT_ACTION_IMPORT_RE.test(updated)) {
                    REACT_ROUTER_CLIENT_ACTION_IMPORT_RE.lastIndex = 0;
                    updated = updated.replace(
                        REACT_ROUTER_CLIENT_ACTION_IMPORT_RE,
                        'Promise.reject(new Error("Dynamic react-router clientActionModule import is disabled in Xingmang 1.0"))',
                    );
                    changed = true;
                }
                if (REACT_ROUTER_CLIENT_MIDDLEWARE_IMPORT_RE.test(updated)) {
                    REACT_ROUTER_CLIENT_MIDDLEWARE_IMPORT_RE.lastIndex = 0;
                    updated = updated.replace(
                        REACT_ROUTER_CLIENT_MIDDLEWARE_IMPORT_RE,
                        'await Promise.reject(new Error("Dynamic react-router clientMiddlewareModule import is disabled in Xingmang 1.0"))',
                    );
                    changed = true;
                }
                if (changed) {
                    return { code: updated, map: null };
                }
            }
            return null;
        },
        buildEnd(error?: unknown) {
            if (error) return;
            if (pluginRuntimeReplaceCount !== 1) {
                this.error(
                    `xm-disable-dynamic-imports expected pluginRuntimeReplaceCount === 1, got ${pluginRuntimeReplaceCount}`,
                );
            }
            if (reactRouterReplaceCount !== 1) {
                this.error(
                    `xm-disable-dynamic-imports expected reactRouterReplaceCount === 1, got ${reactRouterReplaceCount}`,
                );
            }
        },
    };
}

const OPENAI_SDK_DEFAULT_BASE_URL_RE = /\?\?\s*"https:\/\/api\.openai\.com\/v1"/g;

function xmStripUpstreamSdkDefaultUrls() {
    let openaiDefaultUrlReplaceCount = 0;
    return {
        name: "xm-strip-upstream-sdk-default-urls",
        enforce: "pre" as const,
        buildStart() {
            openaiDefaultUrlReplaceCount = 0;
        },
        transform(code: string, id: string) {
            const cleanId = id.split("?")[0].replaceAll("\\", "/");
            if (cleanId.includes("/node_modules/") && cleanId.includes("/@ai-sdk/openai/")) {
                const matches = code.match(OPENAI_SDK_DEFAULT_BASE_URL_RE) ?? [];
                if (matches.length > 0) {
                    openaiDefaultUrlReplaceCount += matches.length;
                    const replaced = code.replace(OPENAI_SDK_DEFAULT_BASE_URL_RE, '?? ""');
                    return { code: replaced, map: null };
                }
            }
            return null;
        },
        buildEnd(error?: unknown) {
            if (error) return;
            if (openaiDefaultUrlReplaceCount !== 1) {
                this.error(
                    `xm-strip-upstream-sdk-default-urls expected openaiDefaultUrlReplaceCount === 1, got ${openaiDefaultUrlReplaceCount}`,
                );
            }
        },
    };
}

const resolvedBase = baseConfig as { plugins?: unknown[]; [key: string]: unknown };

export default {
    ...resolvedBase,
    plugins: [
        xmDisableDynamicModelScript(),
        xmDisableDynamicImports(),
        xmStripUpstreamSdkDefaultUrls(),
        ...(Array.isArray(resolvedBase.plugins) ? resolvedBase.plugins : []),
    ],
};
