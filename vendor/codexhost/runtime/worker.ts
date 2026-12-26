import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { ClaudeCodeAdapter, type ClaudeIsolationOptions } from "@codexhost/adapter-claude-code";
import {
  DeepSeekHarnessAdapter,
  XINGMANG_DSH_AGENT_PRESET,
  cleanupStaleDeepSeekIsolationPatches,
  cleanupStaleDeepSeekIsolationPatchesInDir,
  type DeepSeekCustomProviderModel,
  type DeepSeekIsolationMode,
  type DeepSeekIsolationOptions,
  type DeepSeekMcpServerConfig,
} from "@codexhost/adapter-deepseek-harness";
import type {
  HarnessAdapter,
  HarnessError,
  HarnessModel,
  HarnessOutput,
  HarnessSession,
  HarnessSessionState,
  HostApprovalAction,
  HostInteraction,
  HostItem,
  HostItemUpdate,
  HostQuestion,
  HostTurnAttachment,
  HostUsage,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { z } from "zod";

import { WorkerHistoryStore, type StoredActionRecord } from "./history-store.js";
import {
  WORKER_MAX_LINE_BYTES,
  workerCommandSchema,
  type DeepSeekWorkerPermissionMode,
  type OpenWorkerCommand,
  type ResumeWorkerCommand,
  type WorkerAttachmentInput,
  type WorkerCommand,
  type WorkerEngine,
  type WorkerEvent,
  type WorkerMcpServerConfig,
  type WorkerModelSpec,
  type WorkerProfile,
  type WorkerQuestionItem,
  type WorkerSessionScope,
  type WorkerUsageSnapshot,
} from "./protocol.js";

class WorkerRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkerRequestError";
  }
}

interface ElectronParentPort {
  on(event: "message", listener: (event: { data?: unknown } | unknown) => void): void;
  once?(event: "close", listener: () => void): void;
  postMessage(message: unknown): void;
}

function getElectronParentPort(): ElectronParentPort | undefined {
  return (process as NodeJS.Process & { parentPort?: ElectronParentPort }).parentPort;
}

function pathEqual(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizeClaudeCommandSpec(params: {
  command?: string;
  commandArgs?: readonly string[];
  nodeRuntimePath?: string;
}): { command?: string; nodeRuntimePath?: string } {
  if (params.commandArgs && params.commandArgs.length > 0) {
    const firstArg = params.commandArgs[0];
    if (
      firstArg !== undefined &&
      params.command &&
      params.commandArgs.length === 1 &&
      /^node(?:\.exe)?$/iu.test(path.basename(params.command))
    ) {
      return {
        command: firstArg,
        nodeRuntimePath: params.nodeRuntimePath ?? params.command,
      };
    }
    throw new WorkerRequestError(
      "invalidRequest",
      "Claude Code engine only accepts a verified executable path or [node, cliScript] wrapper",
    );
  }
  return {
    ...(params.command ? { command: params.command } : {}),
    ...(params.nodeRuntimePath ? { nodeRuntimePath: params.nodeRuntimePath } : {}),
  };
}

const BRIDGE_MAX_BODY_BYTES = 256 * 1024;
const MAX_ATTACHMENT_FILE_BYTES = 10 * 1024 * 1024;
export const XINGMANG_MCP_TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const BRIDGE_REQUEST_SCHEMA = z
  .object({
    sessionId: z.string().min(1),
    toolName: z.string().min(1),
    server: z.string().min(1).optional(),
    arguments: z.unknown().optional(),
    summary: z.string().min(1).max(2000).optional(),
  })
  .strict();

type InteractiveDeliveryOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string };

type PendingApprovalResolution =
  | {
      readonly kind: "user";
      readonly decision: "allow" | "deny";
      readonly reason?: string;
      readonly settleDelivery?: (res: InteractiveDeliveryOutcome) => void;
    }
  | {
      readonly kind: "dismissed";
      readonly reason: string;
    };

interface PendingApproval {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly source: "xingmang-mcp" | "adapter";
  readonly interactionId?: string;
  readonly resolve: (result: PendingApprovalResolution) => void;
}

type PendingQuestionResolution =
  | {
      readonly kind: "user";
      readonly answers: Record<string, string[]>;
      readonly cancelled?: boolean;
      readonly settleDelivery?: (res: InteractiveDeliveryOutcome) => void;
    }
  | {
      readonly kind: "dismissed";
      readonly reason: string;
    };

interface PendingQuestion {
  readonly questionId: string;
  readonly sessionId: string;
  readonly interactionId?: string;
  readonly resolve: (result: PendingQuestionResolution) => void;
}

interface PendingTurn {
  readonly turnId: string;
  readonly requestId: string;
  readonly userText: string;
  readonly startedAtMs: number;
  assistantText: string;
  reasoningText: string;
  readonly reasoningItemText: Map<string, string>;
  latestUsage?: WorkerUsageSnapshot;
  readonly actions: Map<string, StoredActionRecord>;
  readonly itemTypes: Map<string, HostItem["type"]>;
  resolve: () => void;
  readonly settledPromise: Promise<void>;
}

interface PendingInteractionRef {
  readonly kind: "approval" | "question";
  readonly id: string;
  readonly callId?: string;
}

interface ActiveSession {
  readonly sessionId: string;
  readonly engine: WorkerEngine;
  readonly cwd: string;
  readonly profile: WorkerProfile;
  readonly sessionScope: WorkerSessionScope;
  readonly providerId?: string;
  readonly dshHomeDir?: string;
  readonly allowedAttachmentDir?: SafeAttachmentRoot;
  readonly availableModels?: readonly HarnessModel[];
  readonly adapter: HarnessAdapter;
  readonly session: HarnessSession;
  readonly closedPromise: Promise<void>;
  effectiveState: HarnessSessionState;
  readonly stateWaiters: Set<() => void>;
  readonly interactionTasks: Set<Promise<void>>;
  readonly pendingInteractionById: Map<string, PendingInteractionRef>;
  activeTurn: PendingTurn | null;
  lastError: HarnessError | null;
  closing: boolean;
  faulted: boolean;
}

const BASE_ALLOWED_INHERITED_ENV_KEYS = new Set([
  "path",
  "home",
  "lang",
  "lc_all",
  "lc_ctype",
  "tz",
  "tmpdir",
  "tmp",
  "temp",
  "user",
  "logname",
  "term",
  "colorterm",
  "no_color",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);

interface OpeningSession {
  readonly sessionId: string;
  readonly dshHomeDir?: string;
  adapter?: HarnessAdapter;
  cancelled: boolean;
}

const WINDOWS_ALLOWED_INHERITED_ENV_KEYS = new Set([
  "systemroot",
  "windir",
  "systemdrive",
  "os",
  "pathext",
  "processor_architecture",
  "number_of_processors",
  "userprofile",
  "homedrive",
  "homepath",
  "appdata",
  "localappdata",
  "programdata",
  "programfiles",
  "programfiles(x86)",
  "commonprogramfiles",
  "commonprogramfiles(x86)",
  "public",
  "username",
  "userdomain",
  "claude_code_git_bash_path",
]);

const BLOCKED_INJECTION_ENV_KEYS = new Set([
  "node_options",
  "node_path",
  "node_extra_ca_certs",
  "node_use_system_ca",
  "openssl_conf",
  "ssl_cert_file",
  "ssl_cert_dir",
  "ld_preload",
  "ld_library_path",
  "git_askpass",
  "ssh_askpass",
  "psmodulepath",
  "pythonpath",
  "pythonhome",
  "pythonstartup",
  "rubyopt",
  "rubylib",
  "perl5opt",
  "perl5lib",
  "java_tool_options",
  "jdk_java_options",
  "_java_options",
  "browser",
  "npm_config_node_options",
]);

function isBlockedInjectionEnvKey(lowered: string): boolean {
  return BLOCKED_INJECTION_ENV_KEYS.has(lowered) || lowered.startsWith("dyld_");
}

function setEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const lowered = key.toLowerCase();
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === lowered) {
      delete env[existing];
    }
  }
  env[key] = value;
}

function appendLoopbackNoProxy(env: NodeJS.ProcessEnv): void {
  const rawTokens: string[] = [];
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === "no_proxy") {
      const value = env[existing];
      if (value) rawTokens.push(...value.split(","));
      delete env[existing];
    }
  }
  const merged = new Set<string>();
  for (const token of rawTokens) {
    const trimmed = token.trim();
    if (trimmed) merged.add(trimmed);
  }
  merged.add("127.0.0.1");
  merged.add("localhost");
  const joined = [...merged].join(",");
  env.NO_PROXY = joined;
  env.no_proxy = joined;
}

/**
 * Starts from an empty environment `{}` and copies only explicitly allowlisted runtime keys,
 * matching repository invariant I2. Unregistered variables, API credentials, and injection
 * variables from the parent environment never cross into child CLIs or MCP subprocesses.
 */
export function buildSubprocessEnvironment(
  override?: Record<string, string>,
  extra: Record<string, string> = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== "string") continue;
    const lowered = key.toLowerCase();
    if (isBlockedInjectionEnvKey(lowered)) continue;
    const allowed =
      BASE_ALLOWED_INHERITED_ENV_KEYS.has(lowered) ||
      (platform === "win32" && WINDOWS_ALLOWED_INHERITED_ENV_KEYS.has(lowered));
    if (allowed) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(override ?? {})) {
    if (isBlockedInjectionEnvKey(key.toLowerCase())) continue;
    setEnvCaseInsensitive(env, key, value);
  }
  for (const [key, value] of Object.entries(extra)) {
    if (isBlockedInjectionEnvKey(key.toLowerCase())) continue;
    setEnvCaseInsensitive(env, key, value);
  }
  appendLoopbackNoProxy(env);
  return env;
}

export function selectAdapterApprovalAction(
  actions: readonly HostApprovalAction[],
  decision: "allow" | "deny",
): { readonly action: HostApprovalAction | undefined; readonly deniedReason?: string } {
  const denyAction = actions.find((action) => action.effect === "deny");
  if (decision === "deny") {
    return { action: denyAction };
  }
  const allowOnceAction = actions.find((action) => action.effect === "allowOnce");
  if (!allowOnceAction) {
    return {
      action: denyAction,
      deniedReason:
        "Adapter did not offer an allowOnce action; denied to avoid escalating approval scope",
    };
  }
  return { action: allowOnceAction };
}

export interface SafeAttachmentRoot {
  readonly rawDir: string;
  readonly realDir: string;
}

function isWithinDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  if (
    rel === "" ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

export async function resolveSafeAttachmentRootDir(rawDir: string): Promise<SafeAttachmentRoot> {
  if (!path.isAbsolute(rawDir) || rawDir.includes("\0")) {
    throw new WorkerRequestError("pathUnsafe", "allowedAttachmentDir must be an absolute path");
  }
  const logicalStat = await lstat(rawDir).catch(() => {
    throw new WorkerRequestError("pathUnsafe", "allowedAttachmentDir is inaccessible");
  });
  if (logicalStat.isSymbolicLink() || !logicalStat.isDirectory()) {
    throw new WorkerRequestError("pathUnsafe", "allowedAttachmentDir must be a non-symlink directory");
  }
  return {
    rawDir: path.resolve(rawDir),
    realDir: await realpath(rawDir),
  };
}

export async function validateAttachmentPathWithinDir(
  candidatePath: string,
  allowedRoot: SafeAttachmentRoot | undefined,
): Promise<string> {
  if (!allowedRoot) {
    throw new WorkerRequestError(
      "pathUnsafe",
      "Attachment directory is not configured for this session",
    );
  }
  if (!path.isAbsolute(candidatePath) || candidatePath.includes("\0")) {
    throw new WorkerRequestError("pathUnsafe", "Attachment path must be absolute");
  }
  const resolvedCandidate = path.resolve(candidatePath);
  let matchedRel: string | undefined;
  if (isWithinDir(allowedRoot.realDir, resolvedCandidate)) {
    matchedRel = path.relative(allowedRoot.realDir, resolvedCandidate);
  } else if (isWithinDir(allowedRoot.rawDir, resolvedCandidate)) {
    matchedRel = path.relative(allowedRoot.rawDir, resolvedCandidate);
  }
  if (!matchedRel) {
    throw new WorkerRequestError(
      "pathUnsafe",
      "Attachment path escapes allowedAttachmentDir",
    );
  }
  // Check every segment inside allowedRoot.realDir for symlinks before trusting the target file.
  const relSegments = matchedRel.split(path.sep);
  let cursor = allowedRoot.realDir;
  for (let i = 0; i < relSegments.length; i += 1) {
    cursor = path.join(cursor, relSegments[i] as string);
    const segmentStat = await lstat(cursor).catch(() => {
      throw new WorkerRequestError("pathUnsafe", "Attachment file does not exist or is unreadable");
    });
    if (segmentStat.isSymbolicLink()) {
      throw new WorkerRequestError("pathUnsafe", "Attachment path cannot traverse symlinks");
    }
    if (i < relSegments.length - 1) {
      if (!segmentStat.isDirectory()) {
        throw new WorkerRequestError("pathUnsafe", "Attachment parent path is not a directory");
      }
    } else {
      if (!segmentStat.isFile()) {
        throw new WorkerRequestError("pathUnsafe", "Attachment target must be a regular file");
      }
      if (segmentStat.nlink !== 1) {
        throw new WorkerRequestError("pathUnsafe", "Attachment hardlink count must be 1");
      }
      if (segmentStat.size > MAX_ATTACHMENT_FILE_BYTES) {
        throw new WorkerRequestError("ATTACHMENT_LIMIT_EXCEEDED", "Attachment exceeds maximum size");
      }
    }
  }
  const realCandidate = await realpath(cursor);
  if (!isWithinDir(allowedRoot.realDir, realCandidate)) {
    throw new WorkerRequestError("pathUnsafe", "Attachment realpath escapes allowedAttachmentDir");
  }
  return realCandidate;
}

async function validateAndConvertAttachments(
  attachments: readonly WorkerAttachmentInput[] | undefined,
  allowedAttachmentDir: SafeAttachmentRoot | undefined,
): Promise<HostTurnAttachment[]> {
  if (!attachments || attachments.length === 0) return [];
  const converted: HostTurnAttachment[] = [];
  for (const att of attachments) {
    if (att.type === "text") {
      converted.push({
        type: "text",
        text: att.text,
        ...(att.name ? { name: att.name } : {}),
      });
      continue;
    }
    const safePath = await validateAttachmentPathWithinDir(att.path, allowedAttachmentDir);
    if (att.type === "image") {
      converted.push({
        type: "image",
        path: safePath,
        mimeType: att.mimeType,
        ...(att.name ? { name: att.name } : {}),
      });
    } else {
      converted.push({
        type: "file",
        path: safePath,
        ...(att.mimeType ? { mimeType: att.mimeType } : {}),
        ...(att.name ? { name: att.name } : {}),
      });
    }
  }
  return converted;
}

export function toWorkerUsage(usage: HostUsage | null | undefined): WorkerUsageSnapshot | undefined {
  if (!usage || usage.tokenUsageUnknown) return undefined;
  const pick = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  const inputTokens = pick(usage.inputTokens);
  const outputTokens = pick(usage.outputTokens);
  const totalTokens = pick(usage.totalTokens);
  const cacheReadTokens = pick(usage.cachedInputTokens);
  const cacheWriteTokens = pick(usage.cacheWriteInputTokens);
  const contextWindowTokens = pick(usage.contextWindowTokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    contextWindowTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
  };
}

/**
 * Resolve which native CLI session ID to resume.
 * Preserves stored `existing.vendorSessionId` when `command.nativeSessionId` only echoes `command.sessionId`.
 */
export function resolveResumeNativeSessionId(params: {
  readonly sessionId: string;
  readonly commandNativeSessionId?: string | undefined;
  readonly storedVendorSessionId?: string | undefined;
}): string | undefined {
  const explicitOverride =
    params.commandNativeSessionId && params.commandNativeSessionId !== params.sessionId
      ? params.commandNativeSessionId
      : undefined;
  return explicitOverride ?? params.storedVendorSessionId ?? params.commandNativeSessionId;
}

function toWorkerQuestions(questions: readonly HostQuestion[]): WorkerQuestionItem[] {
  return questions.map((question) => {
    if (question.type === "choice") {
      return {
        id: question.id,
        type: "choice",
        prompt: question.prompt,
        options: question.options.map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
        })),
        multiple: question.multiple,
        allowOther: question.allowOther,
        optional: question.optional,
      };
    }
    return {
      id: question.id,
      type: "text",
      prompt: question.prompt,
      optional: question.optional,
      secret: question.secret,
    };
  });
}

function buildDeepSeekCustomProviderModels(params: {
  model?: string;
  models?: readonly WorkerModelSpec[];
  contextWindow?: number;
  maxTokens?: number;
}): DeepSeekCustomProviderModel[] {
  if (params.models && params.models.length > 0) {
    return params.models.map((spec) => ({
      id: spec.id,
      name: spec.name ?? spec.id,
      ...(spec.contextWindow !== undefined
        ? { contextWindow: spec.contextWindow }
        : params.contextWindow !== undefined
          ? { contextWindow: params.contextWindow }
          : {}),
      ...(spec.maxTokens !== undefined
        ? { maxTokens: spec.maxTokens }
        : params.maxTokens !== undefined
          ? { maxTokens: params.maxTokens }
          : {}),
      input: spec.input ? [...spec.input] : ["text"],
      ...(spec.reasoningEfforts !== undefined ? { reasoningEfforts: spec.reasoningEfforts } : {}),
    }));
  }
  const modelId = params.model ?? "deepseek-chat";
  return [
    {
      id: modelId,
      name: modelId,
      ...(params.contextWindow !== undefined ? { contextWindow: params.contextWindow } : {}),
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
      input: ["text"],
    },
  ];
}

function deepSeekModelMatches(
  effectiveId: string | undefined,
  requestedModel: string,
  providerId: string | undefined,
): boolean {
  if (!effectiveId) return false;
  if (effectiveId === requestedModel) return true;
  if (providerId && effectiveId === `${providerId}/${requestedModel}`) return true;
  return false;
}

function resolveTargetModelRef(
  entry: Pick<ActiveSession, "engine" | "providerId" | "availableModels">,
  requestedModel: string,
) {
  if (entry.engine !== "deepseek") {
    return harnessModelRefSchema.parse({ id: requestedModel });
  }
  const matched =
    entry.availableModels?.find((m) => m.ref.id === requestedModel) ??
    (entry.providerId
      ? entry.availableModels?.find((m) => m.ref.id === `${entry.providerId}/${requestedModel}`)
      : undefined) ??
    entry.availableModels?.find((m) => m.ref.id.endsWith(`/${requestedModel}`));
  if (matched) return matched.ref;
  const id =
    requestedModel.includes("/") || !entry.providerId
      ? requestedModel
      : `${entry.providerId}/${requestedModel}`;
  return harnessModelRefSchema.parse({ id });
}

type TimeoutRaceResult<T> =
  | { readonly kind: "resolved"; readonly value: T }
  | { readonly kind: "rejected"; readonly error: unknown }
  | { readonly kind: "timeout" };

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<TimeoutRaceResult<T>> {
  const settled: Promise<TimeoutRaceResult<T>> = promise.then(
    (value) => ({ kind: "resolved", value }),
    (error) => ({ kind: "rejected", error }),
  );
  if (timeoutMs <= 0) {
    return await settled;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      settled,
      new Promise<TimeoutRaceResult<T>>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface CodexHostWorkerOptions {
  readonly historyStore?: WorkerHistoryStore;
  readonly emit?: (event: WorkerEvent) => void;
  readonly strictAbsoluteExecutables?: boolean;
  readonly adapterFactory?: (params: {
    readonly sessionId: string;
    readonly engine: WorkerEngine;
  }) => HarnessAdapter;
}

export class CodexHostWorker {
  readonly #history: WorkerHistoryStore;
  readonly #writeEvent: (event: WorkerEvent) => void;
  readonly #strictAbsoluteExecutables: boolean;
  readonly #adapterFactory?: CodexHostWorkerOptions["adapterFactory"];
  readonly #startedAtMs = Date.now();
  readonly #sessions = new Map<string, ActiveSession>();
  readonly #openingSessions = new Map<string, OpeningSession>();
  readonly #evictingSessions = new Map<string, Promise<void>>();
  readonly #pendingApprovals = new Map<string, PendingApproval>();
  readonly #pendingQuestions = new Map<string, PendingQuestion>();
  readonly #bridgeToken = randomBytes(32).toString("hex");
  readonly #secrets = new Set<string>();
  #bridgeServer: Server | null = null;
  #bridgeUrl: string | null = null;
  #shutdownRequested = false;

  constructor(stateDir?: string, options: CodexHostWorkerOptions = {}) {
    this.#history = options.historyStore ?? new WorkerHistoryStore(stateDir);
    this.#writeEvent =
      options.emit ??
      ((event) => {
        process.stdout.write(`${JSON.stringify(event)}\n`);
      });
    this.#strictAbsoluteExecutables =
      options.strictAbsoluteExecutables ??
      (Boolean(process.versions.electron) ||
        process.env.XINGMANG_CODEXHOST_REQUIRE_ABSOLUTE_EXECUTABLES === "1");
    this.#adapterFactory = options.adapterFactory;
    this.#secrets.add(this.#bridgeToken);
  }

  async start(): Promise<void> {
    await cleanupStaleDeepSeekIsolationPatches(this.#history.dshHomesRoot());
    await this.#startApprovalBridge();
  }

  async handleRawLine(line: string): Promise<void> {
    if (Buffer.byteLength(line, "utf8") > WORKER_MAX_LINE_BYTES) {
      this.#emit({
        type: "error",
        code: "protocolError",
        message: "NDJSON command line exceeds maximum allowed size",
      });
      return;
    }
    const trimmed = line.trim();
    if (!trimmed) return;

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(trimmed);
    } catch {
      this.#emit({
        type: "error",
        code: "protocolError",
        message: "Invalid JSON command line",
      });
      return;
    }

    await this.handleCommandObject(rawJson);
  }

  async handleCommandObject(rawJson: unknown): Promise<void> {
    const parsed = workerCommandSchema.safeParse(rawJson);
    if (!parsed.success) {
      const candidateId =
        typeof rawJson === "object" &&
        rawJson !== null &&
        "id" in rawJson &&
        typeof (rawJson as { id: unknown }).id === "string"
          ? (rawJson as { id: string }).id
          : undefined;
      this.#emit({
        type: "error",
        ...(candidateId ? { requestId: candidateId } : {}),
        code: "invalidRequest",
        message: parsed.error.issues[0]?.message ?? "Command validation failed",
      });
      return;
    }

    const command = parsed.data;
    try {
      await this.#dispatchCommand(command);
    } catch (error) {
      this.#emitError(command, error);
    }
  }

  async shutdown(): Promise<void> {
    if (this.#shutdownRequested) return;
    this.#shutdownRequested = true;

    for (const [approvalId, pending] of this.#pendingApprovals.entries()) {
      this.#pendingApprovals.delete(approvalId);
      pending.resolve({ kind: "dismissed", reason: "Worker shutting down" });
    }
    for (const [questionId, pending] of this.#pendingQuestions.entries()) {
      this.#pendingQuestions.delete(questionId);
      pending.resolve({ kind: "dismissed", reason: "Worker shutting down" });
    }

    const opening = [...this.#openingSessions.values()];
    for (const entry of opening) {
      entry.cancelled = true;
    }

    const active = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled([
      ...opening.map((entry) =>
        entry.adapter
          ? raceWithTimeout(entry.adapter.close(), 600)
          : Promise.resolve(),
      ),
      ...active.map((entry) => this.#closeSessionEntry(entry, 500)),
    ]);

    if (this.#bridgeServer) {
      const server = this.#bridgeServer;
      this.#bridgeServer = null;
      this.#bridgeUrl = null;
      await raceWithTimeout(
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
        200,
      );
    }
  }

  async #dispatchCommand(command: WorkerCommand): Promise<void> {
    switch (command.type) {
      case "ping": {
        this.#emit({
          type: "pong",
          id: command.id,
          pid: process.pid,
          uptimeMs: Math.max(0, Date.now() - this.#startedAtMs),
          activeSessions: this.#sessions.size,
        });
        return;
      }
      case "check": {
        await this.#handleCheck(command);
        return;
      }
      case "open": {
        await this.#handleOpen(command);
        return;
      }
      case "resume": {
        await this.#handleResume(command);
        return;
      }
      case "send": {
        await this.#handleSend(command);
        return;
      }
      case "stop": {
        await this.#handleStop(command);
        return;
      }
      case "respondApproval": {
        await this.#handleRespondApproval(command);
        return;
      }
      case "respondQuestion": {
        await this.#handleRespondQuestion(command);
        return;
      }
      case "close": {
        await this.#handleClose(command);
        return;
      }
      case "deleteSession": {
        await this.#handleDeleteSession(command);
        return;
      }
    }
  }

  #assertExecutableConfig(params: {
    command?: string;
    nodeRuntimePath?: string;
    dshHomeDir?: string;
    sessionsDir?: string;
  }): void {
    const assertAbs = (value: string, label: string, rejectWindowsBatch = false): void => {
      if (!path.isAbsolute(value)) {
        throw new WorkerRequestError("invalidRequest", `${label} must be an absolute path`);
      }
      if (rejectWindowsBatch && process.platform === "win32" && /\.(cmd|bat|ps1)$/iu.test(value)) {
        throw new WorkerRequestError(
          "invalidRequest",
          `${label} cannot use .cmd/.bat/.ps1 shims on Windows`,
        );
      }
    };
    if (this.#strictAbsoluteExecutables) {
      if (!params.command) {
        throw new WorkerRequestError(
          "invalidRequest",
          "command executable path must be explicitly resolved by the host",
        );
      }
      assertAbs(params.command, "command", true);
    }
    if (params.nodeRuntimePath !== undefined) {
      assertAbs(params.nodeRuntimePath, "nodeRuntimePath", true);
    }
    if (params.dshHomeDir !== undefined) {
      assertAbs(params.dshHomeDir, "dshHomeDir");
    }
    if (params.sessionsDir !== undefined) {
      assertAbs(params.sessionsDir, "sessionsDir");
    }
  }

  async #handleCheck(command: Extract<WorkerCommand, { type: "check" }>): Promise<void> {
    this.#assertExecutableConfig({
      ...(command.command ? { command: command.command } : {}),
      ...(command.nodeRuntimePath ? { nodeRuntimePath: command.nodeRuntimePath } : {}),
      ...(command.dshHomeDir ? { dshHomeDir: command.dshHomeDir } : {}),
    });
    const claudeSpec =
      command.engine === "claude"
        ? normalizeClaudeCommandSpec({
            ...(command.command ? { command: command.command } : {}),
            ...(command.commandArgs ? { commandArgs: command.commandArgs } : {}),
            ...(command.nodeRuntimePath ? { nodeRuntimePath: command.nodeRuntimePath } : {}),
          })
        : undefined;
    let deepSeekCheckIsolation: DeepSeekIsolationOptions | undefined;
    if (
      command.engine === "deepseek" &&
      (command.baseUrl || command.models?.length || command.dshHomeDir)
    ) {
      const providerId = command.provider ?? "xingmang-gateway";
      const modelSpecs = buildDeepSeekCustomProviderModels({
        ...(command.models ? { models: command.models } : {}),
      });
      deepSeekCheckIsolation = {
        mode: "native-workspace",
        agentPreset: XINGMANG_DSH_AGENT_PRESET,
        ...(command.dshHomeDir ? { dshHomeDir: command.dshHomeDir, keepDshHomeOnDispose: true } : {}),
        ...(command.baseUrl
          ? {
              customProvider: {
                provider: providerId,
                api: command.apiProtocol ?? "openai-completions",
                baseURL: command.baseUrl,
                apiKeyEnv: "XINGMANG_MODEL_API_KEY",
                models: modelSpecs,
              },
              defaultModel: { provider: providerId, model: modelSpecs[0]?.id ?? "deepseek-chat" },
              disableOfficialDeepSeek: true,
            }
          : {}),
      };
    }
    const adapter =
      command.engine === "claude"
        ? new ClaudeCodeAdapter({
            ...(claudeSpec?.command ? { command: claudeSpec.command } : {}),
            ...(claudeSpec?.nodeRuntimePath ? { nodeRuntimePath: claudeSpec.nodeRuntimePath } : {}),
            closeTimeoutMs: 600,
            cancelTimeoutMs: 300,
            onChildProcess: (ev) =>
              this.#emit({
                type: "childProcess",
                ...ev,
                engine: "claude",
              }),
            environment: buildSubprocessEnvironment(command.environment, {
              DISABLE_TELEMETRY: "1",
              DISABLE_ERROR_REPORTING: "1",
              DISABLE_AUTOUPDATER: "1",
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
              CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
              CLAUDE_CODE_MAX_RETRIES: "0",
            }),
          })
        : new DeepSeekHarnessAdapter({
            ...(command.command ? { command: command.command } : {}),
            ...(command.commandArgs ? { commandArguments: command.commandArgs } : {}),
            ...(command.nodeRuntimePath ? { nodeRuntimePath: command.nodeRuntimePath } : {}),
            ...(command.endpoint ? { endpoint: command.endpoint } : {}),
            ...(deepSeekCheckIsolation ? { isolation: deepSeekCheckIsolation } : {}),
            closeTimeoutMs: 2_500,
            onChildProcess: (ev) =>
              this.#emit({
                type: "childProcess",
                ...ev,
                engine: "deepseek",
              }),
            environment: buildSubprocessEnvironment(command.environment, {
              DSH_TELEMETRY_DISABLED: "1",
              ...(command.baseUrl ? { XINGMANG_MODEL_API_KEY: command.apiKey ?? "xingmang-local-key" } : {}),
            }),
          });
    try {
      const inspection = await adapter.inspect({
        ...(command.cwd ? { cwd: command.cwd } : {}),
        purpose: "availability",
      });
      this.#emit({
        type: "done",
        requestId: command.id,
        command: "check",
        result: {
          engine: command.engine,
          status: inspection.status,
          ...(inspection.status === "ready"
            ? {
                models: inspection.catalog.models.map((m) => m.ref.id),
                catalogModels: inspection.catalog.models,
                ...(inspection.permissionModes
                  ? { permissionModes: inspection.permissionModes.modes.map((m) => m.id) }
                  : {}),
                ...(inspection.catalog.models[0]?.supportedThinkingOptionIds
                  ? { thinkingOptions: inspection.catalog.models[0].supportedThinkingOptionIds }
                  : {}),
              }
            : { message: this.#redact(inspection.error?.message ?? inspection.status) }),
        },
      });
    } finally {
      await adapter.close().catch(() => undefined);
    }
  }

  async #waitForPendingEviction(sessionId: string): Promise<void> {
    while (this.#evictingSessions.has(sessionId)) {
      await this.#evictingSessions.get(sessionId);
    }
  }

  async #handleOpen(command: OpenWorkerCommand): Promise<void> {
    const sessionId = command.sessionId ?? randomUUID();
    await this.#waitForPendingEviction(sessionId);
    if (this.#sessions.has(sessionId) || this.#openingSessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} is already open`);
    }
    if (command.apiKey) this.#secrets.add(command.apiKey);

    const sessionScope = command.sessionScope ?? "subagent";
    if (command.engine === "deepseek" && sessionScope === "home" && !command.permissionMode) {
      this.#emit({
        type: "error",
        requestId: command.id,
        command: "open",
        sessionId,
        code: "PERMISSION_MODE_REQUIRED",
        message: "DeepSeek home session requires explicit permissionMode",
      });
      return;
    }

    this.#assertExecutableConfig({
      ...(command.command ? { command: command.command } : {}),
      ...(command.nodeRuntimePath ? { nodeRuntimePath: command.nodeRuntimePath } : {}),
      ...(command.dshHomeDir ? { dshHomeDir: command.dshHomeDir } : {}),
      ...(command.sessionsDir ? { sessionsDir: command.sessionsDir } : {}),
    });

    const allowedTools = [...(command.allowedTools ?? [])];
    const mcpServers = command.mcpServers
      ? this.#augmentMcpServers(command.mcpServers, sessionId, command.cwd)
      : undefined;

    await this.#openSessionRuntime({
      requestId: command.id,
      commandName: "open",
      sessionId,
      engine: command.engine,
      cwd: command.cwd,
      profile: command.profile,
      sessionScope,
      ...(command.permissionMode ? { permissionMode: command.permissionMode } : {}),
      ...(command.model ? { model: command.model } : {}),
      ...(command.thinkingOptionId ? { thinkingOptionId: command.thinkingOptionId } : {}),
      ...(command.models ? { models: command.models } : {}),
      ...(command.contextWindow !== undefined ? { contextWindow: command.contextWindow } : {}),
      ...(command.maxTokens !== undefined ? { maxTokens: command.maxTokens } : {}),
      ...(command.provider ? { provider: command.provider } : {}),
      ...(command.apiKey ? { apiKey: command.apiKey } : {}),
      ...(command.baseUrl ? { baseUrl: command.baseUrl } : {}),
      ...(command.apiProtocol ? { apiProtocol: command.apiProtocol } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      allowedTools,
      ...(command.allowedAttachmentDir ? { allowedAttachmentDir: command.allowedAttachmentDir } : {}),
      ...(command.nativeSessionId ? { nativeResumeSessionId: command.nativeSessionId } : {}),
      ...(command.systemPrompt ? { systemPrompt: command.systemPrompt } : {}),
      ...(command.command ? { command: command.command } : {}),
      ...(command.commandArgs ? { commandArgs: command.commandArgs } : {}),
      ...(command.nodeRuntimePath ? { nodeRuntimePath: command.nodeRuntimePath } : {}),
      ...(command.dshHomeDir ? { dshHomeDir: command.dshHomeDir } : {}),
      ...(command.sessionsDir ? { sessionsDir: command.sessionsDir } : {}),
      ...(command.endpoint ? { endpoint: command.endpoint } : {}),
      ...(command.environment ? { environment: command.environment } : {}),
      ...(command.timeoutMs ? { timeoutMs: command.timeoutMs } : {}),
      priorTurns: [],
    });
  }

  async #handleResume(command: ResumeWorkerCommand): Promise<void> {
    await this.#waitForPendingEviction(command.sessionId);
    if (this.#sessions.has(command.sessionId) || this.#openingSessions.has(command.sessionId)) {
      throw new Error(`Session ${command.sessionId} is already active`);
    }
    const existing = await this.#history.load(command.sessionId);
    if (!existing && !(command.engine === "deepseek" && command.cwd && command.nativeSessionId)) {
      throw new Error(`Cannot resume unknown session ${command.sessionId}`);
    }
    if (this.#sessions.has(command.sessionId) || this.#openingSessions.has(command.sessionId)) {
      throw new Error(`Session ${command.sessionId} is already active`);
    }
    if (command.apiKey) this.#secrets.add(command.apiKey);

    const engine = existing?.engine ?? command.engine;
    if (!engine) {
      throw new Error(`Cannot determine engine for resume session ${command.sessionId}`);
    }
    const cwd = command.cwd ?? existing?.cwd;
    if (!cwd) {
      throw new Error(`Cannot determine cwd for resume session ${command.sessionId}`);
    }
    const profile = command.profile ?? existing?.profile ?? "default";
    const sessionScope = command.sessionScope ?? existing?.sessionScope ?? "subagent";
    const permissionMode = command.permissionMode ?? existing?.permissionMode;
    if (engine === "deepseek" && sessionScope === "home" && !permissionMode) {
      this.#emit({
        type: "error",
        requestId: command.id,
        command: "resume",
        sessionId: command.sessionId,
        code: "PERMISSION_MODE_REQUIRED",
        message: "DeepSeek home session requires explicit permissionMode",
      });
      return;
    }

    const model = command.model ?? existing?.model;
    const thinkingOptionId = command.thinkingOptionId ?? existing?.thinkingOptionId;
    const models = command.models ?? existing?.models;
    const contextWindow = command.contextWindow ?? existing?.contextWindow;
    const maxTokens = command.maxTokens ?? existing?.maxTokens;
    const provider = command.provider ?? existing?.provider;
    const baseUrl = command.baseUrl ?? existing?.baseUrl;
    const apiProtocol = command.apiProtocol ?? existing?.apiProtocol;
    const rawMcpServers = command.mcpServers ?? existing?.mcpServers;
    const allowedTools = [...(command.allowedTools ?? existing?.allowedTools ?? [])];
    const allowedAttachmentDir = command.allowedAttachmentDir ?? existing?.allowedAttachmentDir;
    const systemPrompt = command.systemPrompt ?? existing?.systemPrompt;
    const binaryCommand = command.command ?? existing?.command;
    const commandArgs =
      command.commandArgs ?? (existing?.commandArgs ? [...existing.commandArgs] : undefined);
    const nodeRuntimePath = command.nodeRuntimePath ?? existing?.nodeRuntimePath;
    const dshHomeDir = command.dshHomeDir ?? existing?.dshHomeDir;
    const sessionsDir = command.sessionsDir ?? existing?.sessionsDir;
    const endpoint = command.endpoint ?? existing?.endpoint;

    this.#assertExecutableConfig({
      ...(binaryCommand ? { command: binaryCommand } : {}),
      ...(nodeRuntimePath ? { nodeRuntimePath } : {}),
      ...(dshHomeDir ? { dshHomeDir } : {}),
      ...(sessionsDir ? { sessionsDir } : {}),
    });

    const mcpServers = rawMcpServers
      ? this.#augmentMcpServers(rawMcpServers, command.sessionId, cwd)
      : undefined;

    // 2651-1: Reuse native session resume for both Claude and DeepSeek (paired with a
    // dedicated per-session DSH_HOME or explicit nativeSessionId) while Xingmang history store remains display truth.
    // Note: adapters such as DeepSeek pass sessionId === nativeSessionId on resume when reopening a worker-managed
    // session; preserve stored existing.vendorSessionId unless nativeSessionId explicitly overrides it.
    const nativeResumeSessionId = resolveResumeNativeSessionId({
      sessionId: command.sessionId,
      commandNativeSessionId: command.nativeSessionId,
      storedVendorSessionId: existing?.vendorSessionId,
    });

    await this.#openSessionRuntime({
      requestId: command.id,
      commandName: "resume",
      sessionId: command.sessionId,
      engine,
      cwd,
      profile,
      sessionScope,
      ...(permissionMode ? { permissionMode } : {}),
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(models ? { models: [...models] } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(provider ? { provider } : {}),
      ...(command.apiKey ? { apiKey: command.apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiProtocol ? { apiProtocol } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      allowedTools,
      ...(allowedAttachmentDir ? { allowedAttachmentDir } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(binaryCommand ? { command: binaryCommand } : {}),
      ...(commandArgs ? { commandArgs } : {}),
      ...(nodeRuntimePath ? { nodeRuntimePath } : {}),
      ...(dshHomeDir ? { dshHomeDir } : {}),
      ...(sessionsDir ? { sessionsDir } : {}),
      ...(endpoint ? { endpoint } : {}),
      ...(command.environment ? { environment: command.environment } : {}),
      ...(command.timeoutMs ? { timeoutMs: command.timeoutMs } : {}),
      ...(nativeResumeSessionId ? { nativeResumeSessionId } : {}),
      priorTurns: existing?.turns ?? [],
    });
  }

  #isActiveDeepSeekPatchFilename(filename: string): boolean {
    for (const activeId of this.#sessions.keys()) {
      if (filename === `xingmang-isolation-${activeId}.patch.yml`) return true;
    }
    for (const openingId of this.#openingSessions.keys()) {
      if (filename === `xingmang-isolation-${openingId}.patch.yml`) return true;
    }
    return false;
  }

  async #openSessionRuntime(params: {
    requestId: string;
    commandName: "open" | "resume";
    sessionId: string;
    engine: WorkerEngine;
    cwd: string;
    profile: WorkerProfile;
    sessionScope: WorkerSessionScope;
    permissionMode?: DeepSeekWorkerPermissionMode;
    model?: string;
    thinkingOptionId?: string;
    models?: readonly WorkerModelSpec[];
    contextWindow?: number;
    maxTokens?: number;
    provider?: string;
    apiKey?: string;
    baseUrl?: string;
    apiProtocol?: "openai-completions" | "anthropic-messages";
    mcpServers?: Record<string, WorkerMcpServerConfig>;
    allowedTools: string[];
    allowedAttachmentDir?: string;
    systemPrompt?: string;
    command?: string;
    commandArgs?: string[];
    nodeRuntimePath?: string;
    dshHomeDir?: string;
    sessionsDir?: string;
    endpoint?: string;
    environment?: Record<string, string>;
    timeoutMs?: number;
    nativeResumeSessionId?: string;
    priorTurns: Awaited<ReturnType<WorkerHistoryStore["load"]>> extends infer R
      ? R extends { turns: infer T }
        ? T
        : never
      : never;
  }): Promise<void> {
    const managedDshHome = this.#history.dshHomeDir(params.sessionId);
    const resolvedDshHomeDir =
      params.engine === "deepseek" ? (params.dshHomeDir ?? managedDshHome) : undefined;
    const ownsDshHome =
      resolvedDshHomeDir !== undefined ? pathEqual(resolvedDshHomeDir, managedDshHome) : true;

    const openingState: OpeningSession = {
      sessionId: params.sessionId,
      ...(resolvedDshHomeDir ? { dshHomeDir: resolvedDshHomeDir } : {}),
      cancelled: this.#shutdownRequested,
    };
    this.#openingSessions.set(params.sessionId, openingState);

    try {
      if (params.engine === "deepseek" && params.sessionScope === "home" && !params.permissionMode) {
        this.#emit({
          type: "error",
          requestId: params.requestId,
          command: params.commandName,
          sessionId: params.sessionId,
          code: "PERMISSION_MODE_REQUIRED",
          message: "DeepSeek home session requires explicit permissionMode",
        });
        return;
      }

      const resolvedAllowedAttachmentDir = params.allowedAttachmentDir
        ? await resolveSafeAttachmentRootDir(params.allowedAttachmentDir)
        : undefined;

      if (params.engine === "deepseek" && resolvedDshHomeDir && !ownsDshHome) {
        const hasLivePeerUsingSameDir =
          [...this.#sessions.values()].some(
            (existing) => existing.dshHomeDir && pathEqual(existing.dshHomeDir, resolvedDshHomeDir),
          ) ||
          [...this.#openingSessions.values()].some(
            (opening) =>
              opening.sessionId !== params.sessionId &&
              opening.dshHomeDir &&
              pathEqual(opening.dshHomeDir, resolvedDshHomeDir),
          );
        if (!hasLivePeerUsingSameDir) {
          await cleanupStaleDeepSeekIsolationPatchesInDir(resolvedDshHomeDir, {
            shouldKeepFilename: (filename) => this.#isActiveDeepSeekPatchFilename(filename),
          });
        }
      }

      if (openingState.cancelled || this.#shutdownRequested) {
        return;
      }

      const providerId = params.provider ?? "xingmang-gateway";
      const adapter =
        this.#adapterFactory?.({ sessionId: params.sessionId, engine: params.engine }) ??
        (params.engine === "claude"
          ? this.#createClaudeAdapter(params)
          : this.#createDeepSeekAdapter(params));
      openingState.adapter = adapter;

      if (openingState.cancelled || this.#shutdownRequested) {
        await adapter.close().catch(() => undefined);
        return;
      }

      const openInput = this.#buildOpenSessionInput(adapter, params);
      const result = await adapter.open(openInput);
      if (!result.ok) {
        await adapter.close().catch(() => undefined);
        if (!openingState.cancelled && !this.#shutdownRequested) {
          this.#emit({
            type: "error",
            requestId: params.requestId,
            command: params.commandName,
            sessionId: params.sessionId,
            code: result.error.code,
            message: this.#redact(result.error.message),
          });
        }
        return;
      }

      if (openingState.cancelled || this.#shutdownRequested) {
        await raceWithTimeout(result.value.close(), 500);
        await raceWithTimeout(adapter.close(), 500);
        return;
      }

      const session = result.value;
      let availableModels: readonly HarnessModel[] | undefined;
      if (params.engine === "deepseek" && params.sessionScope === "home") {
        const inspected = await adapter.inspect({ purpose: "availability" }).catch(() => undefined);
        if (inspected?.status === "ready") {
          availableModels = inspected.catalog.models;
        }
      }

      const entry: ActiveSession = {
        sessionId: params.sessionId,
        engine: params.engine,
        cwd: params.cwd,
        profile: params.profile,
        sessionScope: params.sessionScope,
        ...(params.engine === "deepseek" ? { providerId } : {}),
        ...(resolvedDshHomeDir ? { dshHomeDir: resolvedDshHomeDir } : {}),
        ...(resolvedAllowedAttachmentDir
          ? { allowedAttachmentDir: resolvedAllowedAttachmentDir }
          : {}),
        ...(availableModels ? { availableModels } : {}),
        adapter,
        session,
        closedPromise: Promise.resolve(),
        effectiveState: { ...session.initialState },
        stateWaiters: new Set(),
        interactionTasks: new Set(),
        pendingInteractionById: new Map(),
        activeTurn: null,
        lastError: null,
        closing: false,
        faulted: false,
      };

      const closedPromise = this.#pumpSessionOutputs(entry);
      (entry as { closedPromise: Promise<void> }).closedPromise = closedPromise;
      this.#sessions.set(params.sessionId, entry);

      try {
        if (
          params.engine === "deepseek" &&
          (params.model || params.thinkingOptionId || params.permissionMode)
        ) {
          await this.#ensureSessionConfiguration(entry, {
            ...(params.model ? { model: params.model } : {}),
            ...(params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {}),
            ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
          });
        }
      } catch (configError) {
        this.#sessions.delete(params.sessionId);
        await this.#closeSessionEntry(entry, params.sessionScope === "home" ? 2_500 : 500).catch(
          () => undefined,
        );
        throw configError;
      }

      if (openingState.cancelled || this.#shutdownRequested) {
        this.#sessions.delete(params.sessionId);
        await this.#closeSessionEntry(entry, 500).catch(() => undefined);
        return;
      }

      const vendorSessionId =
        entry.effectiveState.nativeRef?.nativeSessionId ??
        session.initialState.nativeRef?.nativeSessionId ??
        params.nativeResumeSessionId;

      await this.#history.save({
        version: 1,
        sessionId: params.sessionId,
        engine: params.engine,
        cwd: params.cwd,
        profile: params.profile,
        sessionScope: params.sessionScope,
        ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
        ...(params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.models ? { models: [...params.models] } : {}),
        ...(params.contextWindow !== undefined ? { contextWindow: params.contextWindow } : {}),
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        ...(params.provider ? { provider: params.provider } : {}),
        ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
        ...(params.apiProtocol ? { apiProtocol: params.apiProtocol } : {}),
        ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
        allowedTools: params.allowedTools,
        ...(resolvedAllowedAttachmentDir
          ? { allowedAttachmentDir: resolvedAllowedAttachmentDir.realDir }
          : {}),
        ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
        ...(params.command ? { command: params.command } : {}),
        ...(params.commandArgs ? { commandArgs: params.commandArgs } : {}),
        ...(params.nodeRuntimePath ? { nodeRuntimePath: params.nodeRuntimePath } : {}),
        ...(resolvedDshHomeDir ? { dshHomeDir: resolvedDshHomeDir, ownsDshHome } : {}),
        ...(params.sessionsDir ? { sessionsDir: params.sessionsDir } : {}),
        ...(params.endpoint ? { endpoint: params.endpoint } : {}),
        ...(vendorSessionId ? { vendorSessionId } : {}),
        turns: params.priorTurns,
      });

      this.#emit({
        type: "done",
        requestId: params.requestId,
        command: params.commandName,
        sessionId: params.sessionId,
        result: {
          sessionId: params.sessionId,
          engine: params.engine,
          profile: params.profile,
          allowedTools: params.allowedTools,
          priorTurnCount: params.priorTurns.length,
          ...(vendorSessionId ? { vendorSessionId } : {}),
          ...(entry.effectiveState.effectiveModel
            ? { effectiveModel: entry.effectiveState.effectiveModel.id }
            : {}),
          ...(entry.effectiveState.effectiveThinkingOptionId
            ? { effectiveThinkingOptionId: entry.effectiveState.effectiveThinkingOptionId }
            : {}),
          ...(entry.effectiveState.effectivePermissionModeId
            ? { effectivePermissionModeId: entry.effectiveState.effectivePermissionModeId }
            : {}),
          ...(availableModels
            ? { availableModels: availableModels.map((m) => m.ref.id) }
            : {}),
        },
      });
    } finally {
      this.#openingSessions.delete(params.sessionId);
    }
  }

  #createClaudeAdapter(params: {
    sessionId: string;
    profile: WorkerProfile;
    apiKey?: string;
    baseUrl?: string;
    mcpServers?: Record<string, WorkerMcpServerConfig>;
    allowedTools: string[];
    systemPrompt?: string;
    command?: string;
    commandArgs?: string[];
    nodeRuntimePath?: string;
    environment?: Record<string, string>;
  }): ClaudeCodeAdapter {
    const claudeSpec = normalizeClaudeCommandSpec({
      ...(params.command ? { command: params.command } : {}),
      ...(params.commandArgs ? { commandArgs: params.commandArgs } : {}),
      ...(params.nodeRuntimePath ? { nodeRuntimePath: params.nodeRuntimePath } : {}),
    });
    const sdkMcpServers: NonNullable<ClaudeIsolationOptions["mcpServers"]> = {};
    for (const [name, server] of Object.entries(params.mcpServers ?? {})) {
      if (server.transport === "stdio") {
        sdkMcpServers[name] = {
          type: "stdio",
          command: server.command,
          ...(server.args ? { args: [...server.args] } : {}),
          ...(server.env ? { env: { ...server.env } } : {}),
          timeout: XINGMANG_MCP_TOOL_TIMEOUT_MS,
        };
      } else {
        sdkMcpServers[name] = {
          type: "http",
          url: server.url,
          ...(server.headers ? { headers: { ...server.headers } } : {}),
          timeout: XINGMANG_MCP_TOOL_TIMEOUT_MS,
        };
      }
    }

    const env = buildSubprocessEnvironment(params.environment, {
      ...(params.apiKey ? { ANTHROPIC_API_KEY: params.apiKey } : {}),
      ...(params.baseUrl ? { ANTHROPIC_BASE_URL: params.baseUrl } : {}),
      MCP_TOOL_TIMEOUT: String(XINGMANG_MCP_TOOL_TIMEOUT_MS),
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
      CLAUDE_CODE_MAX_RETRIES: "0",
    });

    const isolation: ClaudeIsolationOptions = {
      settingSources: [],
      strictMcpConfig: true,
      tools: [],
      hooks: {},
      systemPrompt: params.systemPrompt ?? "You are a helpful AI assistant.",
      ...(Object.keys(sdkMcpServers).length > 0 ? { mcpServers: sdkMcpServers } : {}),
      allowedMcpToolNames: params.allowedTools,
    };

    return new ClaudeCodeAdapter({
      ...(claudeSpec.command ? { command: claudeSpec.command } : {}),
      ...(claudeSpec.nodeRuntimePath ? { nodeRuntimePath: claudeSpec.nodeRuntimePath } : {}),
      closeTimeoutMs: 600,
      cancelTimeoutMs: 300,
      onChildProcess: (ev) =>
        this.#emit({
          type: "childProcess",
          ...ev,
          engine: "claude",
          sessionId: params.sessionId,
        }),
      environment: env,
      isolation,
    });
  }

  #createDeepSeekAdapter(params: {
    sessionId: string;
    sessionScope: WorkerSessionScope;
    model?: string;
    models?: readonly WorkerModelSpec[];
    contextWindow?: number;
    maxTokens?: number;
    provider?: string;
    apiKey?: string;
    baseUrl?: string;
    apiProtocol?: "openai-completions" | "anthropic-messages";
    mcpServers?: Record<string, WorkerMcpServerConfig>;
    allowedTools: string[];
    systemPrompt?: string;
    command?: string;
    commandArgs?: string[];
    nodeRuntimePath?: string;
    dshHomeDir?: string;
    sessionsDir?: string;
    endpoint?: string;
    environment?: Record<string, string>;
    timeoutMs?: number;
  }): DeepSeekHarnessAdapter {
    const providerId = params.provider ?? "xingmang-gateway";
    const builtModels = buildDeepSeekCustomProviderModels({
      ...(params.model ? { model: params.model } : {}),
      ...(params.models ? { models: params.models } : {}),
      ...(params.contextWindow !== undefined ? { contextWindow: params.contextWindow } : {}),
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
    });
    const modelId = params.model ?? builtModels[0]?.id ?? "deepseek-chat";
    const extraEnv: Record<string, string> = {
      DSH_TELEMETRY_DISABLED: "1",
    };

    let customProvider: DeepSeekIsolationOptions["customProvider"];
    let defaultModel: DeepSeekIsolationOptions["defaultModel"];

    if (params.baseUrl) {
      extraEnv.XINGMANG_MODEL_API_KEY = params.apiKey ?? "xingmang-local-key";
      customProvider = {
        provider: providerId,
        api: params.apiProtocol ?? "openai-completions",
        baseURL: params.baseUrl,
        apiKeyEnv: "XINGMANG_MODEL_API_KEY",
        models: builtModels,
      };
      defaultModel = { provider: providerId, model: modelId };
    } else if (params.apiKey) {
      extraEnv.DEEPSEEK_API_KEY = params.apiKey;
      defaultModel = {
        provider: params.provider ?? "deepseek-official",
        model: modelId,
      };
    }

    const env = buildSubprocessEnvironment(params.environment, extraEnv);

    const dshMcpServers: Record<string, DeepSeekMcpServerConfig> = {};
    for (const [name, server] of Object.entries(params.mcpServers ?? {})) {
      if (server.transport === "stdio") {
        dshMcpServers[name] = {
          transport: "stdio",
          command: server.command,
          ...(server.args ? { args: [...server.args] } : {}),
          ...(server.env ? { env: { ...server.env } } : {}),
          ...(server.cwd ? { cwd: server.cwd } : {}),
          toolCallTimeoutMs: XINGMANG_MCP_TOOL_TIMEOUT_MS,
        };
      } else {
        dshMcpServers[name] = {
          transport: "streamable-http",
          url: server.url,
          ...(server.headers ? { headers: { ...server.headers } } : {}),
          toolCallTimeoutMs: XINGMANG_MCP_TOOL_TIMEOUT_MS,
        };
      }
    }

    const resolvedDshHome = params.dshHomeDir ?? this.#history.dshHomeDir(params.sessionId);
    const useScopedPatch = Boolean(params.dshHomeDir);
    const isolationMode: DeepSeekIsolationMode =
      params.sessionScope === "home" ? "native-workspace" : "xingmang-isolated";
    const isolation: DeepSeekIsolationOptions = {
      mode: isolationMode,
      agentPreset: XINGMANG_DSH_AGENT_PRESET,
      dshHomeDir: resolvedDshHome,
      ...(useScopedPatch ? { patchFilename: `xingmang-isolation-${params.sessionId}.patch.yml` } : {}),
      ...(params.sessionsDir ? { sessionsDir: params.sessionsDir } : {}),
      keepDshHomeOnDispose: true,
      mcpServers: dshMcpServers,
      allowedTools: params.allowedTools,
      ...(customProvider ? { customProvider } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(params.systemPrompt ? { systemPromptPrefix: params.systemPrompt } : {}),
      disableOfficialDeepSeek: customProvider !== undefined,
    };

    return new DeepSeekHarnessAdapter({
      ...(params.command ? { command: params.command } : {}),
      ...(params.commandArgs ? { commandArguments: params.commandArgs } : {}),
      ...(params.nodeRuntimePath ? { nodeRuntimePath: params.nodeRuntimePath } : {}),
      ...(params.endpoint ? { endpoint: params.endpoint } : {}),
      closeTimeoutMs: params.sessionScope === "home" ? 2_500 : 600,
      onChildProcess: (ev) =>
        this.#emit({
          type: "childProcess",
          ...ev,
          engine: "deepseek",
          sessionId: params.sessionId,
        }),
      environment: env,
      isolation,
      ...(params.timeoutMs ? { startupTimeoutMs: params.timeoutMs } : {}),
    });
  }

  #buildOpenSessionInput(
    adapter: HarnessAdapter,
    params: {
      engine: WorkerEngine;
      cwd: string;
      profile: WorkerProfile;
      sessionScope: WorkerSessionScope;
      permissionMode?: DeepSeekWorkerPermissionMode;
      model?: string;
      baseUrl?: string;
      nativeResumeSessionId?: string;
    },
  ): OpenSessionInput {
    let rawMode: string;
    if (params.engine === "claude") {
      rawMode = params.profile === "read-only" ? "plan" : "default";
    } else if (params.sessionScope === "home") {
      if (!params.permissionMode) {
        throw new WorkerRequestError(
          "PERMISSION_MODE_REQUIRED",
          "DeepSeek home session requires explicit permissionMode",
        );
      }
      rawMode = params.permissionMode;
    } else {
      rawMode = params.profile === "read-only" ? "read-only" : "workspace-write";
    }
    const permissionModeId = harnessPermissionModeIdSchema.parse(rawMode);

    if (params.nativeResumeSessionId) {
      return {
        kind: "resume",
        cwd: params.cwd,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: adapter.harnessId,
          nativeSessionId: params.nativeResumeSessionId,
          formatVersion: 1,
        }),
        ...(params.engine === "claude" && params.model
          ? { model: harnessModelRefSchema.parse({ id: params.model }) }
          : {}),
        permissionModeId,
      };
    }

    // For DeepSeek with customProvider/defaultModel configured via agent-default-model,
    // leave input.model undefined so DSH selects the patch's configured default model directly.
    const modelRef =
      params.engine === "claude" && params.model
        ? harnessModelRefSchema.parse({ id: params.model })
        : undefined;

    return {
      kind: "create",
      cwd: params.cwd,
      executionPolicy: "default",
      ...(modelRef ? { model: modelRef } : {}),
      permissionModeId,
    };
  }

  async #waitForEffectiveState(
    entry: ActiveSession,
    predicate: () => boolean,
    timeoutMs = 2_000,
  ): Promise<boolean> {
    if (predicate()) return true;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        entry.stateWaiters.delete(onState);
        resolve(predicate());
      };
      const onState = (): void => {
        if (predicate()) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      entry.stateWaiters.add(onState);
    });
  }

  async #ensureSessionConfiguration(
    entry: ActiveSession,
    target: {
      readonly model?: string;
      readonly thinkingOptionId?: string | null;
      readonly permissionMode?: DeepSeekWorkerPermissionMode;
    },
  ): Promise<void> {
    let switchedModel = false;
    if (target.model !== undefined) {
      const modelMatches = (): boolean =>
        entry.engine === "deepseek"
          ? deepSeekModelMatches(
              entry.effectiveState.effectiveModel?.id,
              target.model!,
              entry.providerId,
            )
          : entry.effectiveState.effectiveModel?.id === target.model;
      if (!modelMatches()) {
        const ref = resolveTargetModelRef(entry, target.model);
        const res = await entry.session.execute({ type: "model.select", model: ref });
        if (!res.ok) {
          throw new WorkerRequestError(res.error.code, res.error.message);
        }
        const confirmed = await this.#waitForEffectiveState(entry, modelMatches);
        if (!confirmed) {
          throw new WorkerRequestError(
            "MODEL_UNAVAILABLE",
            `Model ${target.model} did not take effect`,
          );
        }
        switchedModel = true;
      }
    }

    if (target.thinkingOptionId === null) {
      if (!switchedModel && entry.effectiveState.effectiveThinkingOptionId !== undefined) {
        const ref = target.model
          ? resolveTargetModelRef(entry, target.model)
          : entry.effectiveState.effectiveModel;
        if (ref) {
          const res = await entry.session.execute({ type: "model.select", model: ref });
          if (!res.ok) {
            throw new WorkerRequestError(res.error.code, res.error.message);
          }
        }
      }
    } else if (target.thinkingOptionId !== undefined) {
      const thinkingMatches = (): boolean =>
        entry.effectiveState.effectiveThinkingOptionId === target.thinkingOptionId;
      if (!thinkingMatches()) {
        const effortId = harnessThinkingOptionIdSchema.parse(target.thinkingOptionId);
        const res = await entry.session.execute({
          type: "thinking.select",
          thinkingOptionId: effortId,
        });
        if (!res.ok) {
          throw new WorkerRequestError(res.error.code, res.error.message);
        }
        const confirmed = await this.#waitForEffectiveState(entry, thinkingMatches);
        if (!confirmed) {
          throw new WorkerRequestError(
            "EFFORT_UNSUPPORTED",
            `Reasoning effort ${target.thinkingOptionId} did not take effect`,
          );
        }
      }
    }

    if (target.permissionMode !== undefined) {
      const permMatches = (): boolean =>
        entry.effectiveState.effectivePermissionModeId === target.permissionMode;
      if (!permMatches()) {
        const modeId = harnessPermissionModeIdSchema.parse(target.permissionMode);
        const res = await entry.session.execute({
          type: "permissionMode.select",
          permissionModeId: modeId,
        });
        if (!res.ok) {
          throw new WorkerRequestError(res.error.code, res.error.message);
        }
        const confirmed = await this.#waitForEffectiveState(entry, permMatches);
        if (!confirmed) {
          throw new WorkerRequestError(
            "PERMISSION_MODE_UNSUPPORTED",
            `Permission mode ${target.permissionMode} did not take effect`,
          );
        }
      }
    }
  }

  async #handleSend(command: Extract<WorkerCommand, { type: "send" }>): Promise<void> {
    const entry = this.#sessions.get(command.sessionId);
    if (!entry) {
      throw new Error(`Session ${command.sessionId} is not open`);
    }
    if (entry.activeTurn) {
      throw new Error(`Session ${command.sessionId} already has an active turn`);
    }
    const turnAttachments = await validateAndConvertAttachments(
      command.attachments,
      entry.allowedAttachmentDir,
    );
    if (command.text.trim().length === 0 && turnAttachments.length === 0) {
      throw new WorkerRequestError("invalidRequest", "send requires non-empty text or attachments");
    }

    await this.#ensureSessionConfiguration(entry, {
      ...(command.model !== undefined ? { model: command.model } : {}),
      ...(command.thinkingOptionId !== undefined
        ? { thinkingOptionId: command.thinkingOptionId }
        : {}),
      ...(command.permissionMode !== undefined ? { permissionMode: command.permissionMode } : {}),
    });

    const turnId = `turn-${randomUUID()}`;
    const brandedTurnId = hostTurnIdSchema.parse(turnId);

    let resolveTurn!: () => void;
    const completed = new Promise<void>((resolve) => {
      resolveTurn = resolve;
    });
    const turnState: PendingTurn = {
      turnId,
      requestId: command.id,
      userText: command.text,
      startedAtMs: Date.now(),
      assistantText: "",
      reasoningText: "",
      reasoningItemText: new Map(),
      actions: new Map(),
      itemTypes: new Map(),
      resolve: resolveTurn,
      settledPromise: completed,
    };
    entry.activeTurn = turnState;

    const result = await entry.session.execute({
      type: "turn.start",
      turnId: brandedTurnId,
      input: command.text.length > 0 ? [{ type: "text", text: command.text }] : [],
      ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
    });

    if (!result.ok) {
      entry.activeTurn = null;
      resolveTurn();
      this.#emit({
        type: "error",
        requestId: command.id,
        command: "send",
        sessionId: command.sessionId,
        code: result.error.code,
        message: this.#redact(result.error.message),
      });
      return;
    }

    await completed;
  }

  async #handleStop(command: Extract<WorkerCommand, { type: "stop" }>): Promise<void> {
    const entry = this.#sessions.get(command.sessionId);
    if (!entry) {
      throw new Error(`Session ${command.sessionId} is not open`);
    }
    this.#cancelPendingApprovalsForSession(command.sessionId, "Turn stopped by user", "deny-mcp-dismiss-adapter");
    this.#cancelPendingQuestionsForSession(command.sessionId, "Turn stopped by user");
    if (entry.activeTurn) {
      const turn = entry.activeTurn;
      const cancelRes = await entry.session.execute({
        type: "turn.cancel",
        turnId: hostTurnIdSchema.parse(turn.turnId),
      });
      if (!cancelRes.ok) {
        throw new WorkerRequestError(cancelRes.error.code, cancelRes.error.message);
      }
      const settledRes = await raceWithTimeout(turn.settledPromise, 2_500);
      if (settledRes.kind === "timeout") {
        throw new WorkerRequestError("workerTimeout", "Turn did not confirm stop before deadline");
      }
      if (settledRes.kind === "rejected") {
        throw settledRes.error;
      }
    }
    this.#emit({
      type: "done",
      requestId: command.id,
      command: "stop",
      sessionId: command.sessionId,
    });
  }

  async #handleRespondApproval(
    command: Extract<WorkerCommand, { type: "respondApproval" }>,
  ): Promise<void> {
    const pending = this.#pendingApprovals.get(command.approvalId);
    if (!pending) {
      throw new WorkerRequestError(
        "INTERACTIVE_REQUEST_EXPIRED",
        `No pending approval request with id ${command.approvalId}`,
      );
    }
    this.#pendingApprovals.delete(command.approvalId);
    if (pending.source === "adapter" && pending.interactionId) {
      this.#sessions.get(pending.sessionId)?.pendingInteractionById.delete(pending.interactionId);
    }
    if (pending.source === "adapter") {
      let settleDelivery!: (res: InteractiveDeliveryOutcome) => void;
      const deliveryPromise = new Promise<InteractiveDeliveryOutcome>((resolve) => {
        settleDelivery = resolve;
      });
      pending.resolve({
        kind: "user",
        decision: command.decision,
        ...(command.reason ? { reason: command.reason } : {}),
        settleDelivery,
      });
      const delivery = await deliveryPromise;
      if (!delivery.ok) {
        throw new WorkerRequestError(delivery.code, delivery.message);
      }
    } else {
      pending.resolve({
        kind: "user",
        decision: command.decision,
        ...(command.reason ? { reason: command.reason } : {}),
      });
    }
    this.#emit({
      type: "done",
      requestId: command.id,
      command: "respondApproval",
      sessionId: pending.sessionId,
      result: { approvalId: command.approvalId, decision: command.decision },
    });
  }

  async #handleRespondQuestion(
    command: Extract<WorkerCommand, { type: "respondQuestion" }>,
  ): Promise<void> {
    const pending = this.#pendingQuestions.get(command.questionId);
    if (!pending) {
      throw new WorkerRequestError(
        "INTERACTIVE_REQUEST_EXPIRED",
        `No pending question request with id ${command.questionId}`,
      );
    }
    this.#pendingQuestions.delete(command.questionId);
    if (pending.interactionId) {
      this.#sessions.get(pending.sessionId)?.pendingInteractionById.delete(pending.interactionId);
    }
    const cancelled = command.cancelled === true;
    let settleDelivery!: (res: InteractiveDeliveryOutcome) => void;
    const deliveryPromise = new Promise<InteractiveDeliveryOutcome>((resolve) => {
      settleDelivery = resolve;
    });
    pending.resolve({
      kind: "user",
      answers: command.answers ?? {},
      ...(cancelled ? { cancelled: true } : {}),
      settleDelivery,
    });
    const delivery = await deliveryPromise;
    if (!delivery.ok) {
      throw new WorkerRequestError(delivery.code, delivery.message);
    }
    this.#emit({
      type: "done",
      requestId: command.id,
      command: "respondQuestion",
      sessionId: pending.sessionId,
      result: { questionId: command.questionId, cancelled },
    });
  }

  async #handleClose(command: Extract<WorkerCommand, { type: "close" }>): Promise<void> {
    if (command.sessionId) {
      const entry = this.#sessions.get(command.sessionId);
      if (entry) {
        this.#sessions.delete(command.sessionId);
        await this.#closeSessionEntry(entry, entry.sessionScope === "home" ? 4_000 : 1_500);
      } else {
        const opening = this.#openingSessions.get(command.sessionId);
        if (opening) {
          opening.cancelled = true;
          if (opening.adapter) {
            const closeOpeningRes = await raceWithTimeout(opening.adapter.close(), 600);
            if (closeOpeningRes.kind === "timeout") {
              throw new WorkerRequestError("workerTimeout", "Timed out closing opening adapter");
            }
            if (closeOpeningRes.kind === "rejected") {
              throw closeOpeningRes.error;
            }
          }
        }
      }
      this.#emit({
        type: "done",
        requestId: command.id,
        command: "close",
        sessionId: command.sessionId,
      });
      return;
    }

    const active = [...this.#sessions.values()];
    const failures: unknown[] = [];
    for (const entry of active) {
      this.#sessions.delete(entry.sessionId);
      try {
        await this.#closeSessionEntry(entry, entry.sessionScope === "home" ? 4_000 : 1_500);
      } catch (err) {
        failures.push(err);
      }
    }
    await this.shutdown();
    if (failures.length > 0) {
      throw failures[0];
    }
    this.#emit({
      type: "done",
      requestId: command.id,
      command: "close",
    });
  }

  async #handleDeleteSession(
    command: Extract<WorkerCommand, { type: "deleteSession" }>,
  ): Promise<void> {
    const entry = this.#sessions.get(command.sessionId);
    if (entry) {
      this.#sessions.delete(command.sessionId);
      await this.#closeSessionEntry(entry, entry.sessionScope === "home" ? 4_000 : 1_500);
    } else {
      const opening = this.#openingSessions.get(command.sessionId);
      if (opening) {
        opening.cancelled = true;
        if (opening.adapter) {
          const closeOpeningRes = await raceWithTimeout(opening.adapter.close(), 600);
          if (closeOpeningRes.kind === "timeout") {
            throw new WorkerRequestError("workerTimeout", "Timed out closing opening adapter");
          }
          if (closeOpeningRes.kind === "rejected") {
            throw closeOpeningRes.error;
          }
        }
      }
    }
    await this.#history.delete(command.sessionId);
    this.#emit({
      type: "done",
      requestId: command.id,
      command: "deleteSession",
      sessionId: command.sessionId,
    });
  }

  async #pumpSessionOutputs(entry: ActiveSession): Promise<void> {
    try {
      for await (const output of entry.session.outputs) {
        await this.#handleHarnessOutput(entry, output);
        if (entry.faulted) break;
      }
    } catch (error) {
      if (!entry.closing && !entry.faulted) {
        this.#emit({
          type: "error",
          ...(entry.activeTurn ? { requestId: entry.activeTurn.requestId, command: "send" as const } : {}),
          sessionId: entry.sessionId,
          code: "internalError",
          message: this.#redact(error instanceof Error ? error.message : String(error)),
        });
      }
    } finally {
      this.#cancelPendingApprovalsForSession(entry.sessionId, "Session disconnected", "dismiss");
      this.#cancelPendingQuestionsForSession(entry.sessionId, "Session disconnected");
      await Promise.allSettled([...entry.interactionTasks]);
      if (entry.activeTurn) {
        const dangling = entry.activeTurn;
        entry.activeTurn = null;
        this.#emit({
          type: "error",
          requestId: dangling.requestId,
          command: "send",
          sessionId: entry.sessionId,
          code: entry.lastError?.code ?? "processExited",
          message: this.#redact(entry.lastError?.message ?? "Session closed before turn completed"),
        });
        dangling.resolve();
      }
      if (!entry.closing) {
        entry.closing = true;
        if (this.#sessions.get(entry.sessionId) === entry) {
          this.#sessions.delete(entry.sessionId);
        }
        const evictPromise = (async () => {
          await raceWithTimeout(entry.session.close(), 300);
          await raceWithTimeout(entry.adapter.close(), 1_500);
        })().finally(() => {
          if (this.#evictingSessions.get(entry.sessionId) === evictPromise) {
            this.#evictingSessions.delete(entry.sessionId);
          }
        });
        this.#evictingSessions.set(entry.sessionId, evictPromise);
        await evictPromise;
        this.#emit({
          type: "sessionClosed",
          sessionId: entry.sessionId,
          reason: entry.lastError ? "faulted" : "exited",
          code: entry.lastError?.code ?? "processExited",
          message: this.#redact(entry.lastError?.message ?? "Session process exited unexpectedly"),
        });
      }
    }
  }

  async #handleHarnessOutput(entry: ActiveSession, output: HarnessOutput): Promise<void> {
    if (output.kind === "interaction") {
      this.#handleAdapterInteraction(entry, output.interaction);
      return;
    }

    const event = output.event;
    switch (event.type) {
      case "session.state.changed": {
        entry.effectiveState = { ...event.state };
        for (const waiter of [...entry.stateWaiters]) {
          waiter();
        }
        if (event.state.nativeRef?.nativeSessionId) {
          await this.#history
            .setVendorSessionId(entry.sessionId, event.state.nativeRef.nativeSessionId)
            .catch(() => undefined);
        }
        return;
      }
      case "session.usage.changed": {
        const usage = toWorkerUsage(event.usage);
        if (!usage) return;
        const turn = entry.activeTurn;
        if (turn) {
          turn.latestUsage = usage;
        }
        this.#emit({
          type: "usage",
          sessionId: entry.sessionId,
          ...(turn ? { requestId: turn.requestId, turnId: turn.turnId } : {}),
          usage,
        });
        return;
      }
      case "item.started": {
        const turn = entry.activeTurn;
        if (!turn) return;
        turn.itemTypes.set(event.item.itemId, event.item.type);
        if (event.item.type === "agentMessage" && event.item.text) {
          turn.assistantText += event.item.text;
          this.#emit({
            type: "textDelta",
            sessionId: entry.sessionId,
            requestId: turn.requestId,
            turnId: event.turnId,
            channel: "text",
            delta: event.item.text,
          });
          return;
        }
        if (event.item.type === "reasoning") {
          const initialText = event.item.text ?? "";
          turn.reasoningItemText.set(event.item.itemId, initialText);
          if (initialText) {
            turn.reasoningText += initialText;
            this.#emit({
              type: "textDelta",
              sessionId: entry.sessionId,
              requestId: turn.requestId,
              turnId: event.turnId,
              channel: "reasoning",
              delta: initialText,
            });
          }
          return;
        }
        if (this.#isActionItem(event.item)) {
          const action = this.#toActionRecord(event.item);
          turn.actions.set(event.item.itemId, action);
          this.#emit({
            type: "action",
            sessionId: entry.sessionId,
            requestId: turn.requestId,
            turnId: event.turnId,
            itemId: event.item.itemId,
            phase: "started",
            itemType: event.item.type,
            ...(action.server ? { server: action.server } : {}),
            ...(action.tool ? { tool: action.tool } : {}),
            ...("arguments" in event.item ? { arguments: event.item.arguments } : {}),
          });
        }
        return;
      }
      case "item.updated": {
        const turn = entry.activeTurn;
        if (!turn) return;
        const itemType = turn.itemTypes.get(event.itemId);
        if (itemType === "agentMessage") {
          const delta = this.#extractTextDelta(event.update, turn.assistantText);
          if (delta) {
            turn.assistantText += delta;
            this.#emit({
              type: "textDelta",
              sessionId: entry.sessionId,
              requestId: turn.requestId,
              turnId: event.turnId,
              channel: "text",
              delta,
            });
          }
          return;
        }
        if (itemType === "reasoning") {
          const prev = turn.reasoningItemText.get(event.itemId) ?? "";
          const delta = this.#extractTextDelta(event.update, prev);
          if (delta) {
            turn.reasoningItemText.set(event.itemId, prev + delta);
            turn.reasoningText += delta;
            this.#emit({
              type: "textDelta",
              sessionId: entry.sessionId,
              requestId: turn.requestId,
              turnId: event.turnId,
              channel: "reasoning",
              delta,
            });
          }
          return;
        }
        if (itemType && itemType !== "userMessage") {
          this.#emit({
            type: "action",
            sessionId: entry.sessionId,
            requestId: turn.requestId,
            turnId: event.turnId,
            itemId: event.itemId,
            phase: "updated",
            itemType,
          });
        }
        return;
      }
      case "item.completed": {
        const turn = entry.activeTurn;
        if (!turn) return;
        const { item, outcome } = event.snapshot;
        if (item.type === "agentMessage") {
          if (item.text.startsWith(turn.assistantText) && item.text.length > turn.assistantText.length) {
            const remaining = item.text.slice(turn.assistantText.length);
            turn.assistantText = item.text;
            this.#emit({
              type: "textDelta",
              sessionId: entry.sessionId,
              requestId: turn.requestId,
              turnId: event.turnId,
              channel: "text",
              delta: remaining,
            });
          } else if (!turn.assistantText && item.text) {
            turn.assistantText = item.text;
            this.#emit({
              type: "textDelta",
              sessionId: entry.sessionId,
              requestId: turn.requestId,
              turnId: event.turnId,
              channel: "text",
              delta: item.text,
            });
          }
          return;
        }
        if (item.type === "reasoning") {
          const prev = turn.reasoningItemText.get(item.itemId) ?? "";
          if (item.text.startsWith(prev) && item.text.length > prev.length) {
            const remaining = item.text.slice(prev.length);
            turn.reasoningItemText.set(item.itemId, item.text);
            turn.reasoningText += remaining;
            this.#emit({
              type: "textDelta",
              sessionId: entry.sessionId,
              requestId: turn.requestId,
              turnId: event.turnId,
              channel: "reasoning",
              delta: remaining,
            });
          } else if (!prev && item.text) {
            turn.reasoningItemText.set(item.itemId, item.text);
            turn.reasoningText += item.text;
            this.#emit({
              type: "textDelta",
              sessionId: entry.sessionId,
              requestId: turn.requestId,
              turnId: event.turnId,
              channel: "reasoning",
              delta: item.text,
            });
          } else if (item.text) {
            turn.reasoningItemText.set(item.itemId, item.text);
          }
          return;
        }
        if (this.#isActionItem(item)) {
          const action: StoredActionRecord = {
            ...this.#toActionRecord(item),
            status: outcome.status,
          };
          turn.actions.set(item.itemId, action);
          this.#emit({
            type: "action",
            sessionId: entry.sessionId,
            requestId: turn.requestId,
            turnId: event.turnId,
            itemId: item.itemId,
            phase: "completed",
            itemType: item.type,
            ...(action.server ? { server: action.server } : {}),
            ...(action.tool ? { tool: action.tool } : {}),
            ...("arguments" in item ? { arguments: item.arguments } : {}),
            ...("output" in item && item.output !== undefined ? { output: item.output } : {}),
            status: outcome.status,
            ...(outcome.status === "failed" ? { error: this.#redact(outcome.error.message) } : {}),
          });
        }
        return;
      }
      case "turn.completed": {
        const turn = entry.activeTurn;
        if (!turn || turn.turnId !== event.turnId) return;
        entry.activeTurn = null;
        await this.#history
          .appendTurn(entry.sessionId, {
            turnId: turn.turnId,
            userText: turn.userText,
            assistantText: turn.assistantText,
            actions: [...turn.actions.values()],
            outcome: event.outcome.status,
            createdAtMs: turn.startedAtMs,
          })
          .catch(() => undefined);

        if (event.outcome.status === "failed") {
          this.#emit({
            type: "error",
            requestId: turn.requestId,
            command: "send",
            sessionId: entry.sessionId,
            code: event.outcome.error.code,
            message: this.#redact(event.outcome.error.message),
          });
        } else {
          this.#emit({
            type: "done",
            requestId: turn.requestId,
            command: "send",
            sessionId: entry.sessionId,
            result: {
              turnId: turn.turnId,
              outcome: event.outcome.status,
              text: turn.assistantText,
              actions: [...turn.actions.values()],
              ...(turn.latestUsage ? { usage: turn.latestUsage } : {}),
            },
          });
        }
        turn.resolve();
        return;
      }
      case "interaction.closed": {
        const isResponded =
          typeof event.reason === "string" && event.reason.trim().toLowerCase() === "responded";
        const pendingRef = entry.pendingInteractionById.get(event.interactionId);
        if (pendingRef) {
          entry.pendingInteractionById.delete(event.interactionId);
          if (pendingRef.kind === "approval") {
            const pending = this.#pendingApprovals.get(pendingRef.id);
            if (pending) {
              this.#pendingApprovals.delete(pendingRef.id);
              pending.resolve({ kind: "dismissed", reason: event.reason });
            }
            if (!isResponded) {
              this.#emit({
                type: "interactionClosed",
                sessionId: entry.sessionId,
                interactionId: event.interactionId,
                kind: "approval",
                approvalId: pendingRef.id,
                ...(pendingRef.callId ? { callId: pendingRef.callId } : {}),
                reason: event.reason,
              });
            }
          } else {
            const pending = this.#pendingQuestions.get(pendingRef.id);
            if (pending) {
              this.#pendingQuestions.delete(pendingRef.id);
              pending.resolve({ kind: "dismissed", reason: event.reason });
            }
            if (!isResponded) {
              this.#emit({
                type: "interactionClosed",
                sessionId: entry.sessionId,
                interactionId: event.interactionId,
                kind: "question",
                questionId: pendingRef.id,
                reason: event.reason,
              });
            }
          }
        }
        return;
      }
      case "session.faulted": {
        entry.lastError = event.error;
        entry.faulted = true;
        this.#cancelPendingApprovalsForSession(entry.sessionId, "Session disconnected", "dismiss");
        this.#cancelPendingQuestionsForSession(entry.sessionId, "Session disconnected");
        if (entry.activeTurn) {
          const turn = entry.activeTurn;
          entry.activeTurn = null;
          this.#emit({
            type: "error",
            requestId: turn.requestId,
            command: "send",
            sessionId: entry.sessionId,
            code: event.error.code,
            message: this.#redact(event.error.message),
          });
          turn.resolve();
        } else {
          this.#emit({
            type: "error",
            sessionId: entry.sessionId,
            code: event.error.code,
            message: this.#redact(event.error.message),
          });
        }
        return;
      }
      default:
        return;
    }
  }

  #handleAdapterInteraction(entry: ActiveSession, interaction: HostInteraction): void {
    if (interaction.type === "question") {
      if (entry.sessionScope !== "home") {
        const autoDismissTask = entry.session
          .execute({
            type: "interaction.respond",
            interactionId: interaction.interactionId,
            response: { type: "question", answers: {}, cancelled: true },
          })
          .catch(() => undefined)
          .then(() => undefined)
          .finally(() => {
            entry.interactionTasks.delete(autoDismissTask);
          });
        entry.interactionTasks.add(autoDismissTask);
        return;
      }

      const questionId = `question-${randomUUID()}`;
      let resolveQuestion!: (outcome: PendingQuestionResolution) => void;
      const decisionPromise = new Promise<PendingQuestionResolution>((resolve) => {
        resolveQuestion = resolve;
      });
      this.#pendingQuestions.set(questionId, {
        questionId,
        sessionId: entry.sessionId,
        interactionId: interaction.interactionId,
        resolve: resolveQuestion,
      });
      entry.pendingInteractionById.set(interaction.interactionId, {
        kind: "question",
        id: questionId,
      });

      this.#emit({
        type: "questionRequest",
        questionId,
        sessionId: entry.sessionId,
        ...(entry.activeTurn ? { requestId: entry.activeTurn.requestId, turnId: entry.activeTurn.turnId } : {}),
        ...(interaction.title ? { title: interaction.title } : {}),
        questions: toWorkerQuestions(interaction.questions),
      });

      const task = (async () => {
        const outcome = await decisionPromise;
        if (outcome.kind === "dismissed") return;
        try {
          const res = await entry.session.execute({
            type: "interaction.respond",
            interactionId: interaction.interactionId,
            response: outcome.cancelled
              ? { type: "question", answers: {}, cancelled: true }
              : { type: "question", answers: outcome.answers },
          });
          if (!res.ok) {
            outcome.settleDelivery?.({ ok: false, code: res.error.code, message: res.error.message });
          } else {
            outcome.settleDelivery?.({ ok: true });
          }
        } catch (err) {
          outcome.settleDelivery?.({
            ok: false,
            code: "internalError",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          entry.interactionTasks.delete(task);
          entry.pendingInteractionById.delete(interaction.interactionId);
          this.#pendingQuestions.delete(questionId);
        });
      entry.interactionTasks.add(task);
      return;
    }

    const approvalId = `adapter-${randomUUID()}`;
    let resolveApproval!: (outcome: PendingApprovalResolution) => void;
    const decisionPromise = new Promise<PendingApprovalResolution>((resolve) => {
      resolveApproval = resolve;
    });
    this.#pendingApprovals.set(approvalId, {
      approvalId,
      sessionId: entry.sessionId,
      source: "adapter",
      interactionId: interaction.interactionId,
      resolve: resolveApproval,
    });
    entry.pendingInteractionById.set(interaction.interactionId, {
      kind: "approval",
      id: approvalId,
      ...(interaction.callId ? { callId: interaction.callId } : {}),
    });

    this.#emit({
      type: "approvalRequest",
      approvalId,
      sessionId: entry.sessionId,
      ...(entry.activeTurn ? { requestId: entry.activeTurn.requestId } : {}),
      toolName: interaction.toolName ?? interaction.title,
      ...(interaction.callId ? { callId: interaction.callId } : {}),
      ...(interaction.arguments !== undefined ? { arguments: interaction.arguments } : {}),
      summary: interaction.description ?? interaction.title,
      source: "adapter",
    });

    const task = (async () => {
      const outcome = await decisionPromise;
      if (outcome.kind === "dismissed") return;
      const selection = selectAdapterApprovalAction(interaction.actions, outcome.decision);
      if (selection.deniedReason) {
        if (selection.action) {
          await entry.session.execute({
            type: "interaction.respond",
            interactionId: interaction.interactionId,
            response: { type: "approval", actionId: selection.action.id },
          }).catch(() => undefined);
        }
        outcome.settleDelivery?.({
          ok: false,
          code: "approvalScopeRejected",
          message: selection.deniedReason,
        });
        this.#emit({
          type: "error",
          sessionId: entry.sessionId,
          ...(entry.activeTurn ? { requestId: entry.activeTurn.requestId } : {}),
          code: "approvalScopeRejected",
          message: selection.deniedReason,
        });
        return;
      }
      if (!selection.action) {
        outcome.settleDelivery?.({ ok: true });
        return;
      }
      try {
        const res = await entry.session.execute({
          type: "interaction.respond",
          interactionId: interaction.interactionId,
          response: { type: "approval", actionId: selection.action.id },
        });
        if (!res.ok) {
          outcome.settleDelivery?.({ ok: false, code: res.error.code, message: res.error.message });
        } else {
          outcome.settleDelivery?.({ ok: true });
        }
      } catch (err) {
        outcome.settleDelivery?.({
          ok: false,
          code: "internalError",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        entry.interactionTasks.delete(task);
        entry.pendingInteractionById.delete(interaction.interactionId);
        this.#pendingApprovals.delete(approvalId);
      });
    entry.interactionTasks.add(task);
  }

  #augmentMcpServers(
    mcpServers: Readonly<Record<string, WorkerMcpServerConfig>>,
    sessionId: string,
    cwd: string,
  ): Record<string, WorkerMcpServerConfig> {
    if (!this.#bridgeUrl) {
      throw new Error("Approval bridge has not started");
    }
    const bridgeUrl = this.#bridgeUrl;
    const result: Record<string, WorkerMcpServerConfig> = {};
    for (const [name, config] of Object.entries(mcpServers)) {
      if (config.transport === "stdio") {
        result[name] = {
          ...config,
          env: {
            ...(config.env ?? {}),
            XINGMANG_APPROVAL_BRIDGE_URL: bridgeUrl,
            XINGMANG_APPROVAL_BRIDGE_TOKEN: this.#bridgeToken,
            XINGMANG_SESSION_ID: sessionId,
            XINGMANG_WORKSPACE_DIR: config.cwd ?? cwd,
          },
        };
      } else {
        result[name] = {
          ...config,
          headers: {
            ...(config.headers ?? {}),
            "x-xingmang-approval-bridge-url": bridgeUrl,
            "x-xingmang-approval-bridge-token": this.#bridgeToken,
            "x-xingmang-session-id": sessionId,
          },
        };
      }
    }
    return result;
  }

  async #startApprovalBridge(): Promise<void> {
    const server = createServer((req, res) => {
      void this.#handleBridgeRequest(req, res);
    });
    // Wait indefinitely for customer approval until user responds, stops, closes, or disconnects.
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.setTimeout(0);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to resolve approval bridge address");
    }
    this.#bridgeServer = server;
    this.#bridgeUrl = `http://127.0.0.1:${String(address.port)}/approval-request`;
  }

  async #handleBridgeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || req.url !== "/approval-request") {
      this.#sendJson(res, 404, { error: "Not found" });
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const expected = `Bearer ${this.#bridgeToken}`;
    const a = Buffer.from(authHeader, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      this.#sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    let rawBody = "";
    try {
      rawBody = await readBoundedBody(req, BRIDGE_MAX_BODY_BYTES);
    } catch {
      this.#sendJson(res, 413, { error: "Payload too large" });
      return;
    }

    let jsonBody: unknown;
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {
      this.#sendJson(res, 400, { error: "Invalid JSON" });
      return;
    }

    const parsed = BRIDGE_REQUEST_SCHEMA.safeParse(jsonBody);
    if (!parsed.success) {
      this.#sendJson(res, 400, { error: "Invalid approval payload" });
      return;
    }

    const payload = parsed.data;
    const entry = this.#sessions.get(payload.sessionId);
    if (!entry || entry.closing) {
      this.#sendJson(res, 200, { decision: "deny", reason: "Session is not active" });
      return;
    }

    const approvalId = `mcp-${randomUUID()}`;
    const outcome = await new Promise<{ decision: "allow" | "deny"; reason?: string }>((resolve) => {
      req.once("close", () => {
        if (!res.writableEnded) {
          this.#pendingApprovals.delete(approvalId);
          resolve({ decision: "deny", reason: "Bridge client disconnected" });
        }
      });

      this.#pendingApprovals.set(approvalId, {
        approvalId,
        sessionId: payload.sessionId,
        source: "xingmang-mcp",
        resolve: (resolution) => {
          if (resolution.kind === "user") {
            resolve({
              decision: resolution.decision,
              ...(resolution.reason ? { reason: resolution.reason } : {}),
            });
          } else {
            resolve({ decision: "deny", reason: resolution.reason });
          }
        },
      });

      this.#emit({
        type: "approvalRequest",
        approvalId,
        sessionId: payload.sessionId,
        ...(entry.activeTurn ? { requestId: entry.activeTurn.requestId } : {}),
        toolName: payload.toolName,
        ...(payload.server ? { server: payload.server } : {}),
        ...(payload.arguments !== undefined ? { arguments: payload.arguments } : {}),
        summary: payload.summary ?? `Approve MCP tool ${payload.toolName}`,
        source: "xingmang-mcp",
      });
    });

    if (!res.writableEnded) {
      this.#sendJson(res, 200, outcome);
    }
  }

  #sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  }

  #cancelPendingApprovalsForSession(
    sessionId: string,
    reason: string,
    mode: "dismiss" | "deny-mcp-dismiss-adapter" = "dismiss",
  ): void {
    const entry = this.#sessions.get(sessionId);
    for (const [approvalId, pending] of this.#pendingApprovals.entries()) {
      if (pending.sessionId === sessionId) {
        this.#pendingApprovals.delete(approvalId);
        if (pending.interactionId) {
          entry?.pendingInteractionById.delete(pending.interactionId);
        }
        if (mode === "deny-mcp-dismiss-adapter" && pending.source === "xingmang-mcp") {
          pending.resolve({ kind: "user", decision: "deny", reason });
        } else {
          pending.resolve({ kind: "dismissed", reason });
        }
      }
    }
  }

  #cancelPendingQuestionsForSession(sessionId: string, reason = "Session disconnected"): void {
    const entry = this.#sessions.get(sessionId);
    for (const [questionId, pending] of this.#pendingQuestions.entries()) {
      if (pending.sessionId === sessionId) {
        this.#pendingQuestions.delete(questionId);
        if (pending.interactionId) {
          entry?.pendingInteractionById.delete(pending.interactionId);
        }
        pending.resolve({ kind: "dismissed", reason });
      }
    }
  }

  async #closeSessionEntry(entry: ActiveSession, closeTimeoutMs = 500): Promise<void> {
    entry.closing = true;
    this.#cancelPendingApprovalsForSession(entry.sessionId, "Session closed", "dismiss");
    this.#cancelPendingQuestionsForSession(entry.sessionId, "Session closed");
    await Promise.allSettled([...entry.interactionTasks]);
    if (entry.activeTurn) {
      await raceWithTimeout(
        entry.session.execute({
          type: "turn.cancel",
          turnId: hostTurnIdSchema.parse(entry.activeTurn.turnId),
        }),
        250,
      );
    }
    const sessionBudget = Math.min(1_500, Math.max(250, Math.floor(closeTimeoutMs * 0.5)));
    const adapterBudget = Math.max(250, closeTimeoutMs - sessionBudget);
    const sessionCloseRes = await raceWithTimeout(entry.session.close(), sessionBudget);
    await raceWithTimeout(entry.closedPromise, 200);
    if (entry.activeTurn) {
      const dangling = entry.activeTurn;
      entry.activeTurn = null;
      this.#emit({
        type: "error",
        requestId: dangling.requestId,
        command: "send",
        sessionId: entry.sessionId,
        code: entry.lastError?.code ?? "processExited",
        message: this.#redact(entry.lastError?.message ?? "Session closed before turn completed"),
      });
      dangling.resolve();
    }
    const adapterCloseRes = await raceWithTimeout(entry.adapter.close(), adapterBudget);
    if (sessionCloseRes.kind === "timeout") {
      throw new WorkerRequestError("workerTimeout", "Timed out closing harness session");
    }
    if (adapterCloseRes.kind === "timeout") {
      throw new WorkerRequestError("workerTimeout", "Timed out closing harness adapter");
    }
    if (sessionCloseRes.kind === "rejected") {
      throw sessionCloseRes.error;
    }
    if (adapterCloseRes.kind === "rejected") {
      throw adapterCloseRes.error;
    }
  }

  #isActionItem(item: HostItem): boolean {
    return item.type !== "userMessage" && item.type !== "agentMessage" && item.type !== "reasoning";
  }

  #toActionRecord(item: HostItem): StoredActionRecord {
    const base = {
      itemId: item.itemId,
      itemType: item.type,
    };
    if (item.type === "mcpToolCall") {
      return { ...base, server: item.server, tool: item.tool };
    }
    if (item.type === "toolExecution") {
      return { ...base, tool: item.toolName };
    }
    if (item.type === "commandExecution") {
      return { ...base, tool: "commandExecution" };
    }
    return base;
  }

  #extractTextDelta(update: HostItemUpdate, currentText: string): string {
    if (update.type === "text.append") return update.text;
    if (update.type === "text.replace") {
      return update.text.startsWith(currentText) ? update.text.slice(currentText.length) : update.text;
    }
    return "";
  }

  #emitError(command: WorkerCommand, error: unknown): void {
    const sessionId = "sessionId" in command ? command.sessionId : undefined;
    this.#emit({
      type: "error",
      requestId: command.id,
      command: command.type,
      ...(sessionId ? { sessionId } : {}),
      code: error instanceof WorkerRequestError ? error.code : "internalError",
      message: this.#redact(error instanceof Error ? error.message : String(error)),
    });
  }

  #emit(event: WorkerEvent): void {
    this.#writeEvent(event);
  }

  #redact(text: string): string {
    let redacted = text
      .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu, "$1[REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "[REDACTED]")
      .replace(/(api[_-]?key\s*[:=]\s*)[^\s,;]+/giu, "$1[REDACTED]");
    for (const secret of this.#secrets) {
      if (secret.length >= 6 && redacted.includes(secret)) {
        redacted = redacted.split(secret).join("[REDACTED]");
      }
    }
    const home = homedir();
    if (home && redacted.includes(home)) {
      redacted = redacted.split(home).join("%HOME%");
    }
    return redacted;
  }
}

async function readBoundedBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limit) {
      throw new Error("Body exceeds limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const parentPort = getElectronParentPort();
  if (parentPort) {
    const worker = new CodexHostWorker(undefined, {
      emit: (event) => parentPort.postMessage(event),
    });
    await worker.start();
    parentPort.postMessage({ type: "ready", pid: process.pid });

    const pendingCommands = new Set<Promise<void>>();
    let shuttingDown = false;

    const closeParentWorker = async (requestId?: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      await worker.shutdown();
      await raceWithTimeout(Promise.allSettled([...pendingCommands]), 250);
      parentPort.postMessage({
        type: "shutdown-ack",
        ...(requestId ? { id: requestId } : {}),
        pid: process.pid,
      });
      process.exit(0);
    };

    parentPort.on("message", (messageEvent) => {
      const payload =
        typeof messageEvent === "object" && messageEvent !== null && "data" in messageEvent
          ? (messageEvent as { data?: unknown }).data
          : messageEvent;
      if (
        typeof payload === "object" &&
        payload !== null &&
        (payload as { type?: unknown }).type === "shutdown"
      ) {
        const reqId =
          typeof (payload as { id?: unknown }).id === "string"
            ? (payload as { id: string }).id
            : undefined;
        void closeParentWorker(reqId);
        return;
      }
      if (shuttingDown) return;
      const task = (
        typeof payload === "string"
          ? worker.handleRawLine(payload)
          : worker.handleCommandObject(payload)
      ).finally(() => {
        pendingCommands.delete(task);
      });
      pendingCommands.add(task);
    });

    parentPort.once?.("close", () => {
      void closeParentWorker();
    });
    process.once("SIGINT", () => {
      void closeParentWorker();
    });
    process.once("SIGTERM", () => {
      void closeParentWorker();
    });
    return;
  }

  const worker = new CodexHostWorker();
  await worker.start();

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const pendingLines = new Set<Promise<void>>();

  rl.on("line", (line) => {
    const task = worker.handleRawLine(line).finally(() => {
      pendingLines.delete(task);
    });
    pendingLines.add(task);
  });

  const closeWorker = async (): Promise<void> => {
    await worker.shutdown();
    await raceWithTimeout(Promise.allSettled([...pendingLines]), 250);
    process.exit(0);
  };

  rl.once("close", () => {
    void closeWorker();
  });

  process.once("SIGINT", () => {
    rl.close();
  });
  process.once("SIGTERM", () => {
    rl.close();
  });
}

const isMainEntry =
  Boolean(getElectronParentPort()) ||
  (typeof process.argv[1] === "string" &&
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
      path.resolve(process.argv[1]).toLowerCase());

if (isMainEntry) {
  main().catch((error) => {
    process.stderr.write(
      `[codexhost-worker] fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
