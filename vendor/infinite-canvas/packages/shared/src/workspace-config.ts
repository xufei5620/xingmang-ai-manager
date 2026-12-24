import { z } from "zod";

export const workspaceConfigSchema = z.object({}).strict();
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;
export const defaultWorkspaceConfig: WorkspaceConfig = {};

export const storedWorkspaceConfigSchema = z.object({}).strip();

export const workspaceConfigMutationSchema = z.object({ kind: z.literal("noop") }).strict();
export type WorkspaceConfigMutation = z.infer<typeof workspaceConfigMutationSchema>;

export function applyWorkspaceConfigMutation(current: WorkspaceConfig, _change: WorkspaceConfigMutation): WorkspaceConfig {
    return current;
}
