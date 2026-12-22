// XINGMANG-HOOK: M0-12a Vite build config wrapper enforcing dynamic script isolation (I15)
import path from "node:path";
import { fileURLToPath } from "node:url";
import baseConfig from "../apps/cli/ui/vite.config";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const stubPath = path.resolve(scriptDir, "xm-model-script-stub.ts");
const modelRuntimeSrcDir = path.resolve(scriptDir, "../packages/model-runtime/src");

function xmDisableDynamicModelScript() {
    return {
        name: "xm-disable-dynamic-model-script",
        enforce: "pre" as const,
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
                    return stubPath;
                }
            }
            return null;
        },
    };
}

const resolvedBase = baseConfig as { plugins?: unknown[]; [key: string]: unknown };

export default {
    ...resolvedBase,
    plugins: [xmDisableDynamicModelScript(), ...(Array.isArray(resolvedBase.plugins) ? resolvedBase.plugins : [])],
};
