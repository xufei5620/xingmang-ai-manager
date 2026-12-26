import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  SAFE_SESSION_ID_REGEX,
  type DeepSeekWorkerPermissionMode,
  type WorkerEngine,
  type WorkerMcpServerConfig,
  type WorkerModelSpec,
  type WorkerProfile,
  type WorkerSessionScope,
} from "./protocol.js";

function pathEqual(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export interface StoredActionRecord {
  readonly itemId: string;
  readonly itemType: string;
  readonly tool?: string;
  readonly server?: string;
  readonly status?: string;
}

export interface StoredTurnRecord {
  readonly turnId: string;
  readonly userText: string;
  readonly assistantText: string;
  readonly actions: readonly StoredActionRecord[];
  readonly outcome: string;
  readonly createdAtMs: number;
}

export interface StoredSessionRecord {
  readonly version: 1;
  readonly sessionId: string;
  readonly engine: WorkerEngine;
  readonly cwd: string;
  readonly profile: WorkerProfile;
  readonly sessionScope?: WorkerSessionScope;
  readonly permissionMode?: DeepSeekWorkerPermissionMode;
  readonly thinkingOptionId?: string;
  readonly model?: string;
  readonly models?: readonly WorkerModelSpec[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly provider?: string;
  readonly baseUrl?: string;
  readonly apiProtocol?: "openai-completions" | "anthropic-messages";
  readonly mcpServers?: Readonly<Record<string, WorkerMcpServerConfig>>;
  readonly allowedTools: readonly string[];
  readonly allowedAttachmentDir?: string;
  readonly systemPrompt?: string;
  readonly command?: string;
  readonly commandArgs?: readonly string[];
  readonly nodeRuntimePath?: string;
  readonly dshHomeDir?: string;
  readonly sessionsDir?: string;
  readonly ownsDshHome?: boolean;
  readonly endpoint?: string;
  readonly vendorSessionId?: string;
  readonly turns: readonly StoredTurnRecord[];
}

export function assertSafeSessionId(sessionId: string): string {
  if (!SAFE_SESSION_ID_REGEX.test(sessionId)) {
    throw new Error(`Unsafe sessionId: ${JSON.stringify(sessionId)}`);
  }
  return sessionId;
}

export function defaultStateDir(): string {
  return process.env.XINGMANG_CODEXHOST_STATE_DIR?.trim() || join(tmpdir(), "xingmang-codexhost-state");
}

export interface WorkerHistoryStoreOptions {
  readonly rm?: typeof rm;
}

export class WorkerHistoryStore {
  readonly #stateDir: string;
  readonly #rm: typeof rm;

  constructor(stateDir = defaultStateDir(), options: WorkerHistoryStoreOptions = {}) {
    this.#stateDir = stateDir;
    this.#rm = options.rm ?? rm;
  }

  get stateDir(): string {
    return this.#stateDir;
  }

  #filePath(sessionId: string): string {
    const safeId = assertSafeSessionId(sessionId);
    return join(this.#stateDir, `${safeId}.session.json`);
  }

  dshHomesRoot(): string {
    return join(this.#stateDir, "dsh-homes");
  }

  dshHomeDir(sessionId: string): string {
    const safeId = assertSafeSessionId(sessionId);
    return join(this.dshHomesRoot(), safeId);
  }

  async delete(sessionId: string): Promise<void> {
    const safeId = assertSafeSessionId(sessionId);
    const sessionPath = this.#filePath(safeId);
    const managedDshHome = this.dshHomeDir(safeId);
    let existing: StoredSessionRecord | undefined;
    try {
      existing = await this.load(safeId);
    } catch {
      // Fall back to conservative check below if session metadata is unreadable.
    }
    const ownsDshHome =
      existing === undefined
        ? true
        : (existing.ownsDshHome ??
          (!existing.dshHomeDir || pathEqual(existing.dshHomeDir, managedDshHome)));
    if (ownsDshHome) {
      // Delete session directory before metadata file and surface errors (e.g. EBUSY/EPERM on Windows)
      // so a locked directory keeps the session record intact for retry instead of reporting success.
      await this.#rm(managedDshHome, { recursive: true, force: true });
    } else if (existing?.dshHomeDir) {
      // Caller-owned persistent home/shared JSONL dirs must never be recursively wiped on single-session deletion.
      await this.#rm(join(existing.dshHomeDir, `xingmang-isolation-${safeId}.patch.yml`), {
        force: true,
      }).catch(() => undefined);
    }
    await this.#rm(sessionPath, { force: true });
  }

  async load(sessionId: string): Promise<StoredSessionRecord | undefined> {
    const path = this.#filePath(sessionId);
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as StoredSessionRecord;
      if (parsed?.version !== 1 || parsed.sessionId !== sessionId) {
        throw new Error(`Corrupt session history file for ${sessionId}`);
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async save(record: StoredSessionRecord): Promise<void> {
    assertSafeSessionId(record.sessionId);
    await mkdir(this.#stateDir, { recursive: true, mode: 0o700 });
    const targetPath = this.#filePath(record.sessionId);
    const tempPath = join(this.#stateDir, `.${record.sessionId}.${randomUUID()}.tmp`);
    const sanitized = stripSecretsFromRecord(record);
    await writeFile(tempPath, `${JSON.stringify(sanitized, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await rename(tempPath, targetPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async appendTurn(sessionId: string, turn: StoredTurnRecord): Promise<StoredSessionRecord> {
    const existing = await this.load(sessionId);
    if (!existing) {
      throw new Error(`Session ${sessionId} not found in history store`);
    }
    const next: StoredSessionRecord = {
      ...existing,
      turns: [...existing.turns, turn],
    };
    await this.save(next);
    return next;
  }

  async setVendorSessionId(sessionId: string, vendorSessionId: string): Promise<void> {
    const existing = await this.load(sessionId);
    if (!existing || existing.vendorSessionId === vendorSessionId) return;
    await this.save({
      ...existing,
      vendorSessionId,
    });
  }
}

function stripSecretsFromRecord(record: StoredSessionRecord): StoredSessionRecord {
  // Never persist environment secrets or bearer credentials to disk.
  const sanitizedMcpServers = record.mcpServers
    ? Object.fromEntries(
        Object.entries(record.mcpServers).map(([name, server]) => {
          if (server.transport === "stdio") {
            const { env: _env, ...rest } = server;
            return [name, rest];
          }
          const { headers: _headers, ...rest } = server;
          return [name, rest];
        }),
      )
    : undefined;
  return {
    ...record,
    ...(sanitizedMcpServers ? { mcpServers: sanitizedMcpServers } : {}),
  };
}
