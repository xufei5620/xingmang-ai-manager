import type { PluginScope } from "@infinite-canvas/plugin-sdk/scope";
import { PluginError, type InstalledPlugin } from "@infinite-canvas/shared/plugins";
import { plugins } from "@workbench/services/plugins/runtime";

const filePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
export function developmentFilesBase(record: InstalledPlugin, instance: string) {
    return `${import.meta.env?.BASE_URL ?? "/"}__plugin_dev__/${encodeURIComponent(record.package.infiniteCanvas.id)}/${encodeURIComponent(record.clientFiles!.generation)}/${instance}/`;
}

export async function openClientFiles(record: InstalledPlugin, scope: PluginScope) {
    const instance = crypto.randomUUID();
    let base: string;
    if (record.local) base = developmentFilesBase(record, instance);
    else if (plugins.clientBase) base = plugins.clientBase(record, instance);
    else {
        scope.signal.throwIfAborted();
        throw new PluginError("PLUGIN_LOAD_FAILED");
    }
    scope.assertActive();
    const styles = record.clientFiles!.styles.map(path => new Promise<void>((resolve, reject) => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.dataset.canvasPlugin = record.package.infiniteCanvas.id;
        link.href = base + filePath(path);
        link.onload = () => resolve();
        link.onerror = () => reject(new PluginError("PLUGIN_LOAD_FAILED"));
        scope.signal.addEventListener("abort", () => { link.remove(); reject(scope.signal.reason); }, { once: true });
        document.head.appendChild(link);
    }));
    await Promise.all(styles);
    scope.assertActive();
    return base + filePath(record.package.infiniteCanvas.client!);
}
