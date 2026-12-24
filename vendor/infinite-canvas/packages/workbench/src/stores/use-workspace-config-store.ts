import { workspaceConfig } from "@workbench/services/workspace-config/runtime";

export const workspaceConfigWrites = {
    get saving() { return false; },
    async flush() {},
};

export async function loadWorkspaceConfig() {
    await workspaceConfig.load().catch(() => null);
}
