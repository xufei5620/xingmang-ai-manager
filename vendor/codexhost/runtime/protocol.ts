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

export const deepSeekPermissionModeSchema = z.enum([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type DeepSeekWorkerPermissionMode = z.infer<typeof deepSeekPermissionModeSchema>;

export const workerModelSpecSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    contextWindow: z.number().int().positive().max(10_000_000).optional(),
    maxTokens: z.number().int().positive().max(1_000_000).optional(),
    input: z.array(z.enum(["text", "image"])).optional(),
    reasoningEfforts: z
      .union([z.literal(false), z.record(z.string().min(1), z.union([z.string().min(1), z.null()]))])
      .optional(),
  })
  .strict();
export type WorkerModelSpec = z.infer<typeof workerModelSpecSchema>;

export const workerAttachmentSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("image"),
      path: z.string().min(1),
      mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
      name: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("file"),
      path: z.string().min(1),
      mimeType: z.string().min(1).optional(),
      name: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("text"),
      text: z.string(),
      name: z.string().min(1).optional(),
    })
    .strict(),
]);
export type WorkerAttachmentInput = z.infer<typeof workerAttachmentSchema>;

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
    provider: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    baseUrl: z.string().url().optional(),
    apiProtocol: z.enum(["openai-completions", "anthropic-messages"]).optional(),
    models: z.array(workerModelSpecSchema).optional(),
    dshHomeDir: z.string().min(1).optional(),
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
    permissionMode: deepSeekPermissionModeSchema.optional(),
    model: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    models: z.array(workerModelSpecSchema).optional(),
    contextWindow: z.number().int().positive().max(10_000_000).optional(),
    maxTokens: z.number().int().positive().max(1_000_000).optional(),
    provider: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    baseUrl: z.string().url().optional(),
    apiProtocol: z.enum(["openai-completions", "anthropic-messages"]).optional(),
    mcpServers: mcpServersMapSchema.optional(),
    allowedTools: z.array(z.string().min(1)).optional(),
    allowedAttachmentDir: z.string().min(1).optional(),
    nativeSessionId: z.string().min(1).optional(),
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
    engine: engineSchema.optional(),
    cwd: z.string().min(1).optional(),
    profile: profileSchema.optional(),
    sessionScope: sessionScopeSchema.optional(),
    permissionMode: deepSeekPermissionModeSchema.optional(),
    model: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    models: z.array(workerModelSpecSchema).optional(),
    contextWindow: z.number().int().positive().max(10_000_000).optional(),
    maxTokens: z.number().int().positive().max(1_000_000).optional(),
    provider: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    baseUrl: z.string().url().optional(),
    apiProtocol: z.enum(["openai-completions", "anthropic-messages"]).optional(),
    mcpServers: mcpServersMapSchema.optional(),
    allowedTools: z.array(z.string().min(1)).optional(),
    allowedAttachmentDir: z.string().min(1).optional(),
    nativeSessionId: z.string().min(1).optional(),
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
    text: z.string(),
    model: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).nullable().optional(),
    permissionMode: deepSeekPermissionModeSchema.optional(),
    attachments: z.array(workerAttachmentSchema).optional(),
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

export const respondQuestionCommandSchema = z
  .object({
    id: nonEmptyIdSchema,
    type: z.literal("respondQuestion"),
    questionId: nonEmptyIdSchema,
    answers: z.record(z.string().min(1), z.array(z.string())).optional(),
    cancelled: z.boolean().optional(),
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

export const workerCommandSchema = z
  .discriminatedUnion("type", [
    pingCommandSchema,
    checkCommandSchema,
    openCommandSchema,
    resumeCommandSchema,
    sendCommandSchema,
    stopCommandSchema,
    respondApprovalCommandSchema,
    respondQuestionCommandSchema,
    closeCommandSchema,
    deleteSessionCommandSchema,
  ])
  .superRefine((cmd, ctx) => {
    if (
      cmd.type === "send" &&
      cmd.text.trim().length === 0 &&
      (cmd.attachments === undefined || cmd.attachments.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["text"],
        message: "send requires non-empty text or at least one attachment",
      });
    }
  });

export type WorkerCommand = z.infer<typeof workerCommandSchema>;
export type OpenWorkerCommand = z.infer<typeof openCommandSchema>;
export type ResumeWorkerCommand = z.infer<typeof resumeCommandSchema>;

export interface WorkerTextDeltaEvent {
  readonly type: "textDelta";
  readonly sessionId: string;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly channel?: "text" | "reasoning";
  readonly delta: string;
}

export interface WorkerQuestionChoiceOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface WorkerQuestionItem {
  readonly id: string;
  readonly type: "choice" | "text";
  readonly prompt: string;
  readonly options?: readonly WorkerQuestionChoiceOption[];
  readonly multiple?: boolean;
  readonly allowOther?: boolean;
  readonly optional?: boolean;
  readonly secret?: boolean;
}

export interface WorkerQuestionRequestEvent {
  readonly type: "questionRequest";
  readonly questionId: string;
  readonly sessionId: string;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly title?: string;
  readonly questions: readonly WorkerQuestionItem[];
}

export interface WorkerUsageSnapshot {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly contextWindowTokens?: number;
}

export interface WorkerUsageEvent {
  readonly type: "usage";
  readonly sessionId: string;
  readonly requestId?: string;
  readonly turnId?: string;
  readonly usage: WorkerUsageSnapshot;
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
  readonly callId?: string;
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

export interface WorkerSessionClosedEvent {
  readonly type: "sessionClosed";
  readonly sessionId: string;
  readonly reason: "faulted" | "exited" | "closed";
  readonly code?: string;
  readonly message?: string;
}

export interface WorkerInteractionClosedEvent {
  readonly type: "interactionClosed";
  readonly sessionId: string;
  readonly interactionId: string;
  readonly kind: "approval" | "question";
  readonly approvalId?: string;
  readonly questionId?: string;
  readonly callId?: string;
  readonly reason?: string;
}

export type WorkerEvent =
  | WorkerReadyEvent
  | WorkerShutdownAckEvent
  | WorkerPongEvent
  | WorkerTextDeltaEvent
  | WorkerActionEvent
  | WorkerApprovalRequestEvent
  | WorkerQuestionRequestEvent
  | WorkerInteractionClosedEvent
  | WorkerUsageEvent
  | WorkerChildProcessEvent
  | WorkerSessionClosedEvent
  | WorkerDoneEvent
  | WorkerErrorEvent;
