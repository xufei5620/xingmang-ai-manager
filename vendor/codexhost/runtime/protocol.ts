import { z } from "zod";

export const WORKER_MAX_LINE_BYTES = 2 * 1024 * 1024;
export const SAFE_SESSION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export const SAFE_SERVER_NAME_REGEX = /^[A-Za-z0-9_-]{1,64}$/u;

export const engineSchema = z.enum(["claude", "deepseek"]);
export type WorkerEngine = z.infer<typeof engineSchema>;

export const profileSchema = z.enum(["default", "read-only"]);
export type WorkerProfile = z.infer<typeof profileSchema>;

export const sessionScopeSchema = z.enum(["home", "subagent"]);
export type WorkerSessionScope = z.infer<typeof sessionScopeSchema>;

export const sessionIdSchema = z
  .string()
  .regex(SAFE_SESSION_ID_REGEX, "Invalid sessionId format");

export const nonEmptyIdSchema = z.string().min(1).max(128);

export const mcpStdioServerSchema = z
  .object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().min(1).optional(),
  })
  .strict();

export const mcpHttpServerSchema = z
  .object({
    transport: z.literal("streamable-http"),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const mcpServerConfigSchema = z.union([mcpStdioServerSchema, mcpHttpServerSchema]);
export type WorkerMcpServerConfig = z.infer<typeof mcpServerConfigSchema>;

export const mcpServersMapSchema = z.record(
  z.string().regex(SAFE_SERVER_NAME_REGEX, "Invalid MCP server name"),
  mcpServerConfigSchema,
);

const environmentMapSchema = z.record(z.string(), z.string());

export const pingCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("ping"),
  })
  .strict();

export const checkCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("check"),
    engine: engineSchema,
    command: z.string().min(1).optional(),
    commandArgs: z.array(z.string()).optional(),
    nodeRuntimePath: z.string().min(1).optional(),
    endpoint: z.string().url().optional(),
    environment: environmentMapSchema.optional(),
    cwd: z.string().min(1).optional(),
  })
  .strict();

export const openCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("open"),
    sessionId: sessionIdSchema.optional(),
    engine: engineSchema,
    cwd: z.string().min(1),
    profile: profileSchema.default("default"),
    sessionScope: sessionScopeSchema.optional(),
    model: z.string().min(1).optional(),
    contextWindow: z.number().int().positive().max(10_000_000).optional(),
    maxTokens: z.number().int().positive().max(1_000_000).optional(),
    provider: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    baseUrl: z.string().url().optional(),
    apiProtocol: z.enum(["openai-completions", "anthropic-messages"]).optional(),
    mcpServers: mcpServersMapSchema.optional(),
    allowedTools: z.array(z.string().min(1)).optional(),
    systemPrompt: z.string().optional(),
    command: z.string().min(1).optional(),
    commandArgs: z.array(z.string()).optional(),
    nodeRuntimePath: z.string().min(1).optional(),
    dshHomeDir: z.string().min(1).optional(),
    sessionsDir: z.string().min(1).optional(),
    endpoint: z.string().url().optional(),
    environment: environmentMapSchema.optional(),
    timeoutMs: z.number().int().positive().max(600_000).optional(),
  })
  .strict();

export const resumeCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("resume"),
    sessionId: sessionIdSchema,
    cwd: z.string().min(1).optional(),
    profile: profileSchema.optional(),
    sessionScope: sessionScopeSchema.optional(),
    model: z.string().min(1).optional(),
    contextWindow: z.number().int().positive().max(10_000_000).optional(),
    maxTokens: z.number().int().positive().max(1_000_000).optional(),
    provider: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    baseUrl: z.string().url().optional(),
    apiProtocol: z.enum(["openai-completions", "anthropic-messages"]).optional(),
    mcpServers: mcpServersMapSchema.optional(),
    allowedTools: z.array(z.string().min(1)).optional(),
    systemPrompt: z.string().optional(),
    command: z.string().min(1).optional(),
    commandArgs: z.array(z.string()).optional(),
    nodeRuntimePath: z.string().min(1).optional(),
    dshHomeDir: z.string().min(1).optional(),
    sessionsDir: z.string().min(1).optional(),
    endpoint: z.string().url().optional(),
    environment: environmentMapSchema.optional(),
    timeoutMs: z.number().int().positive().max(600_000).optional(),
  })
  .strict();

export const sendCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("send"),
    sessionId: sessionIdSchema,
    text: z.string().min(1),
  })
  .strict();

export const stopCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("stop"),
    sessionId: sessionIdSchema,
  })
  .strict();

export const respondApprovalCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("respondApproval"),
    approvalId: nonEmptyIdSchema,
    decision: z.enum(["allow", "deny"]),
    reason: z.string().optional(),
  })
  .strict();

export const closeCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("close"),
    sessionId: sessionIdSchema.optional(),
  })
  .strict();

export const deleteSessionCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("deleteSession"),
    sessionId: sessionIdSchema,
  })
  .strict();

export const workerCommandSchema = z.discriminatedUnion("type", [
  pingCommandSchema,
  checkCommandSchema,
  openCommandSchema,
  resumeCommandSchema,
  sendCommandSchema,
  stopCommandSchema,
  respondApprovalCommandSchema,
  closeCommandSchema,
  deleteSessionCommandSchema,
]);

export type WorkerCommand = z.infer<typeof workerCommandSchema>;
export type OpenWorkerCommand = z.infer<typeof openCommandSchema>;
export type ResumeWorkerCommand = z.infer<typeof resumeCommandSchema>;

export interface WorkerTextDeltaEvent {
  readonly type: "textDelta";
  readonly sessionId: string;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly delta: string;
}

export interface WorkerActionEvent {
  readonly type: "action";
  readonly sessionId: string;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly itemId: string;
  readonly phase: "started" | "updated" | "completed";
  readonly itemType: string;
  readonly title?: string;
  readonly server?: string;
  readonly tool?: string;
  readonly arguments?: unknown;
  readonly output?: unknown;
  readonly status?: string;
  readonly error?: string;
}

export interface WorkerApprovalRequestEvent {
  readonly type: "approvalRequest";
  readonly approvalId: string;
  readonly sessionId: string;
  readonly requestId?: string;
  readonly toolName: string;
  readonly server?: string;
  readonly arguments?: unknown;
  readonly summary: string;
  readonly source: "xingmang-mcp" | "adapter";
}

export interface WorkerDoneEvent {
  readonly type: "done";
  readonly requestId: string;
  readonly command: WorkerCommand["type"];
  readonly sessionId?: string;
  readonly result?: unknown;
}

export interface WorkerReadyEvent {
  readonly type: "ready";
  readonly pid: number;
}

export interface WorkerShutdownAckEvent {
  readonly type: "shutdown-ack";
  readonly id?: string;
  readonly pid: number;
}

export interface WorkerPongEvent {
  readonly type: "pong";
  readonly id: string;
  readonly pid: number;
  readonly uptimeMs: number;
  readonly activeSessions: number;
}

export interface WorkerErrorEvent {
  readonly type: "error";
  readonly requestId?: string;
  readonly command?: WorkerCommand["type"];
  readonly sessionId?: string;
  readonly code: string;
  readonly message: string;
}

export interface WorkerChildProcessEvent {
  readonly type: "childProcess";
  readonly phase: "spawned" | "exited";
  readonly pid: number;
  readonly engine: WorkerEngine;
  readonly detached: boolean;
  readonly command: string;
  readonly startedAtMs: number;
  readonly sessionId?: string;
}

export type WorkerEvent =
  | WorkerReadyEvent
  | WorkerShutdownAckEvent
  | WorkerPongEvent
  | WorkerTextDeltaEvent
  | WorkerActionEvent
  | WorkerApprovalRequestEvent
  | WorkerChildProcessEvent
  | WorkerDoneEvent
  | WorkerErrorEvent;
