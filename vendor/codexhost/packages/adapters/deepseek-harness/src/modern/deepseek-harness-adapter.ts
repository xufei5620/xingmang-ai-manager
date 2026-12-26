import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { isDeepSeekSemVer } from "../generation-selector.js";
import { deepSeekHarnessCommandCatalog } from "../harness-commands.js";

import {
  sanitizeDiagnosticTail,
  type HarnessAdapter,
  type HarnessError,
  type HarnessInspection,
  type HarnessResult,
  type HarnessSession,
  type InspectHarnessInput,
  type OpenSessionInput,
} from "@codexhost/harness-adapter";
import {
  harnessPermissionModeIdSchema,
  harnessIdSchema,
  nativeSessionRefSchema,
  type HarnessId,
  type HarnessPermissionModeCatalog,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";

import { normalizeStoredDeepSeekModelRef, type DeepSeekModelSelection } from "../model-catalog.js";
import { XINGMANG_DSH_AGENT_PRESET } from "../xingmang-isolation.js";

import {
  loadModernModelCatalog,
  ModernModelCatalogError,
  type ModernModelCatalogSnapshot,
} from "./catalog.js";
import {
  modernConfigurationHarnessError,
  modernSelectionForModel,
  ModernConfigurationError,
  readModernConfigurationSnapshot,
  selectModernModel,
  selectModernPermissionMode,
} from "./configuration.js";
import { ModernControlStore, ModernControlStoreError } from "./control-store.js";
import { ModernEventGateway, ModernEventGatewayError } from "./event-gateway.js";
import { ModernHistoryError } from "./history.js";
import {
  openModernJournal,
  ModernJournalError,
  type ModernJournal,
  type ModernJournalOptions,
  type ModernJournalRemote,
} from "./journal.js";
import { loadModernPermissionModeCatalog, ModernPermissionModeError } from "./permission-modes.js";
import {
  deepSeekModernProfile,
  type DeepSeekModernVersion,
  type DeepSeekModernProfile,
} from "../profiles/profile.js";
import {
  ModernRemoteConnection,
  ModernRemoteConnectionError,
  type ModernRemoteCallOptions,
  type ModernRemoteConnectionOptions,
} from "./remote-connection.js";
import { canonicalSessionDirectory } from "./session-directory.js";
import { modernSessionCapabilities, ModernHarnessSession } from "./session.js";
import {
  redactModernCredential,
  sanitizeModernRemoteFailure,
  type ModernRemoteFailure,
  type ModernRemoteResult,
} from "./wire.js";

const DEEPSEEK_HARNESS_ID = harnessIdSchema.parse("deepseek-harness");
const DELEGATION_PERMISSION_PRESET = "danger-full-access";
const DESKTOP_PROFILE_ISOLATION_MESSAGE =
  "DeepSeek Harness Web profile 当前没有可用 Provider。";

function hasDesktopProfilePatch(environment: NodeJS.ProcessEnv | undefined): boolean {
  const env = environment ?? process.env;
  const home =
    env.DSH_HOME?.trim() || path.join(env.HOME || env.USERPROFILE || os.homedir(), ".dsh");
  try {
    return statSync(path.join(home, "profiles", "desktop", "cordis.patch.yml")).isFile();
  } catch {
    return false;
  }
}

function isEmptyModelCatalog(catalog: ModernModelCatalogSnapshot): boolean {
  return catalog.catalog.models.length === 0 && catalog.routableProviders.length === 0;
}

export const DEFAULT_MODERN_IDLE_CLOSE_MS = 60_000;

export interface ModernDeepSeekHarnessAdapterOptions extends ModernRemoteConnectionOptions {
  /** Probed CLI version; Native references and checkpoints record it as their locator. */
  readonly version: DeepSeekModernVersion;
  readonly idleCloseMs?: number;
  readonly toolOutputLimit?: number;
  readonly maxEvents?: number;
  readonly maxHistoryBytes?: number;
  readonly maxBufferedLiveBytes?: number;
  readonly recoveryOpenTimeoutMs?: number;
  readonly promptCorrelationGraceMs?: number;
  readonly acceptedCorrelationTimeoutMs?: number;
  /** Receives a private retirement barrier; close() separately retains cleanup diagnostics. */
  readonly onFault?: (error: HarnessError, retire?: () => Promise<void>) => void;
}

export interface ModernConnectionLike extends ModernJournalRemote {
  readonly stderrTail?: string;
  readonly processStopped?: boolean;
  call<T>(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    options?: ModernRemoteCallOptions,
  ): Promise<ModernRemoteResult<T>>;
  connect(): Promise<void>;
  onFault(listener: (error: ModernRemoteConnectionError) => void): () => void;
  flushSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export interface ModernDeepSeekHarnessAdapterDependencies {
  randomUUID(): string;
  now(): number;
  createConnection(options: ModernRemoteConnectionOptions): ModernConnectionLike;
}

const DEFAULT_DEPENDENCIES: ModernDeepSeekHarnessAdapterDependencies = {
  randomUUID,
  now: () => Date.now(),
  createConnection: (options) => new ModernRemoteConnection(options),
};

/** Exact Modern Adapter assembly over the managed Web Remote. */
export class ModernDeepSeekHarnessAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef: NonNullable<HarnessAdapter["normalizeStoredModelRef"]> = (
    ref,
    catalog,
  ) => {
    const snapshot = this.#catalog;
    if (snapshot && isDeepStrictEqual(snapshot.catalog, catalog)) {
      return normalizeStoredDeepSeekModelRef(ref, snapshot.index);
    }
  };
  readonly commandCatalog = deepSeekHarnessCommandCatalog();
  readonly harnessId: HarnessId = DEEPSEEK_HARNESS_ID;
  #connection!: ModernConnectionLike;
  readonly #connectionOptions: ModernRemoteConnectionOptions;
  readonly #idleCloseMs: number;
  readonly #profile: DeepSeekModernProfile;
  #control!: ModernControlStore;
  #events!: ModernEventGateway;
  readonly #dependencies: ModernDeepSeekHarnessAdapterDependencies;
  readonly #options: ModernDeepSeekHarnessAdapterOptions;
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #opening = new Set<Promise<HarnessResult<HarnessSession>>>();
  readonly #openingCleanupFailures: unknown[] = [];
  readonly #sessionIds = new Set<string>();
  readonly #sessions = new Set<ModernHarnessSession>();
  readonly #pendingRevocations = new Set<string>();
  #removeConnectionFaultListener: () => void = () => undefined;
  readonly #lifetime = new AbortController();
  #accepting = true;
  #connected = false;
  #transportIdleClosed = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #idleClosing: Promise<void> | undefined;
  #catalog: ModernModelCatalogSnapshot | undefined;
  #catalogPromise: Promise<ModernModelCatalogSnapshot> | undefined;
  #permissionModes: Awaited<ReturnType<typeof loadModernPermissionModeCatalog>> | undefined;
  #permissionModesLoaded = false;
  #permissionModesPromise:
    Promise<Awaited<ReturnType<typeof loadModernPermissionModeCatalog>>> | undefined;
  #closePromise: Promise<void> | undefined;
  #faultStopPromise: Promise<void> | undefined;
  #fault: HarnessError | undefined;
  #declaredEventFailure: HarnessError | undefined;
  #faultNotified = false;
  #normalClose = false;
  #processStopped = false;
  #eventRecovery: Promise<void> | undefined;
  #eventReplacementUsed = false;

  constructor(
    options: ModernDeepSeekHarnessAdapterOptions,
    dependencies: Partial<ModernDeepSeekHarnessAdapterDependencies> = {},
  ) {
    this.#options = options;
    this.#profile = deepSeekModernProfile(options.version);
    this.#dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencies };
    this.#idleCloseMs = options.idleCloseMs ?? DEFAULT_MODERN_IDLE_CLOSE_MS;
    const connectionOptions: ModernRemoteConnectionOptions & {
      version?: string;
      idleCloseMs?: number;
      onFault?: (error: HarnessError) => void;
    } = {
      ...options,
    };
    delete connectionOptions.version;
    delete connectionOptions.idleCloseMs;
    delete connectionOptions.onFault;
    this.#connectionOptions = connectionOptions;
    this.#installTransport();
  }

  #installTransport(): void {
    this.#removeConnectionFaultListener();
    this.#connection = this.#dependencies.createConnection(this.#connectionOptions);
    this.#events = new ModernEventGateway(this.#connection, {
      onGenerationLost: (error) => this.#recoverEvents(error),
      onFailureDeclared: (error) => this.#sealEventFailure(toHarnessError(error, "unavailable")),
      onFault: (error) => this.#fail(toHarnessError(error, "unavailable")),
    });
    this.#control = new ModernControlStore(this.#connection, {
      onFault: (error) => this.#fail(toHarnessError(error, "unavailable")),
    });
    this.#removeConnectionFaultListener = this.#connection.onFault((error) => {
      this.#fail(toHarnessError(error, "unavailable"));
    });
    this.#eventReplacementUsed = false;
    this.#connected = false;
  }

  #cancelIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #isQuiescentForIdleClose(): boolean {
    return (
      this.#accepting &&
      this.#connected &&
      !this.#transportIdleClosed &&
      !this.#idleClosing &&
      this.#sessions.size === 0 &&
      this.#sessionIds.size === 0 &&
      this.#opening.size === 0 &&
      this.#inflight.size === 0 &&
      this.#pendingRevocations.size === 0 &&
      !this.#eventRecovery
    );
  }

  #scheduleIdleCloseIfQuiescent(): void {
    if (!this.#isQuiescentForIdleClose()) return;
    if (this.#idleTimer !== undefined) return;
    if (this.#idleCloseMs <= 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      void this.#closeForIdle();
    }, this.#idleCloseMs);
    this.#idleTimer.unref();
  }

  #prepareTransportSync(): void {
    this.#cancelIdleTimer();
    this.#assertAccepting();
    if (this.#transportIdleClosed) {
      this.#installTransport();
      this.#transportIdleClosed = false;
    }
  }

  async #prepareTransport(): Promise<void> {
    this.#cancelIdleTimer();
    while (this.#idleClosing) {
      await this.#idleClosing;
    }
    this.#prepareTransportSync();
  }

  #connectManaged(): Promise<void> {
    if (this.#idleClosing) {
      return this.#prepareTransport().then(() => {
        this.#connected = true;
        return this.#connection.connect();
      });
    }
    this.#prepareTransportSync();
    this.#connected = true;
    return this.#connection.connect();
  }

  async #closeForIdle(): Promise<void> {
    if (!this.#isQuiescentForIdleClose()) return;
    const closing = this.#performIdleClose().finally(() => {
      if (this.#idleClosing === closing) this.#idleClosing = undefined;
    });
    this.#idleClosing = closing;
    await closing;
  }

  async #performIdleClose(): Promise<void> {
    this.#removeConnectionFaultListener();
    this.#removeConnectionFaultListener = () => undefined;
    await this.#events.close().catch(() => undefined);
    await this.#control.close().catch(() => undefined);
    try {
      await this.#connection.close();
      this.#transportIdleClosed = true;
      this.#connected = false;
    } catch (error) {
      if (this.#connection.processStopped === true) {
        this.#openingCleanupFailures.push(error);
        this.#transportIdleClosed = true;
        this.#connected = false;
        return;
      }
      this.#fail(toHarnessError(error, "unavailable"));
    }
  }

  inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    return this.#track(this.#inspect(input.refresh === true));
  }

  open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (!this.#accepting) return Promise.resolve({ ok: false, error: this.#stoppedError() });
    const rejected = validateOpen(input);
    if (rejected) return Promise.resolve({ ok: false, error: rejected });
    const opening = this.#open(input).finally(() => this.#opening.delete(opening));
    this.#opening.add(opening);
    return this.#track(opening);
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#accepting = false;
      const failure = this.#declaredEventFailure;
      if (failure) {
        return this.#startFaultClose(failure, true);
      }
      this.#normalClose = true;
      this.#closePromise = this.#performNormalClose();
    }
    return this.#closePromise;
  }

  async #inspect(refresh: boolean): Promise<HarnessInspection> {
    if (!this.#accepting) {
      return { status: "unavailable", error: this.#stoppedError() };
    }
    const startedAt = this.#dependencies.now();
    let stage = "startup";
    try {
      await this.#connectManaged();
      this.#assertAccepting();
      stage = "model-catalog";
      const catalog = await this.#loadCatalog(refresh);
      this.#assertAccepting();
      stage = "permission-catalog";
      const permissionModes = await this.#loadPermissionModes(refresh);
      this.#assertAccepting();
      return {
        status: "ready",
        catalog: catalog.catalog,
        ...(permissionModes ? { permissionModes } : {}),
        capabilities: modernSessionCapabilities(permissionModes),
      };
    } catch (error) {
      const failure = this.#inspectionError(error, stage, startedAt);
      return {
        status: failure.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: failure,
      };
    }
  }

  async #open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "DeepSeek Harness fork and rollback are disabled in Xingmang runtime",
          retryable: false,
        },
      };
    }
    let detachControl: (() => void) | undefined;
    let journal: ModernJournal | undefined;
    let reservedSessionId: string | undefined;
    let session: ModernHarnessSession | undefined;
    try {
      if (this.#idleClosing) {
        await this.#prepareTransport();
      } else {
        this.#prepareTransportSync();
      }
      const cwd = path.resolve(input.cwd);
      const sessionId =
        input.kind === "create"
          ? `session-${this.#dependencies.randomUUID()}`
          : modernSessionId(input.nativeRef, "resume");
      this.#sessionIds.add(sessionId);
      reservedSessionId = sessionId;
      detachControl = this.#control.attach(sessionId);

      await this.#connectManaged();
      this.#assertAccepting();
      const isolatedMcpNames = Object.keys(this.#options.isolation?.mcpServers ?? {});
      if (isolatedMcpNames.length > 0) {
        await this.#waitForIsolatedMcpServers(isolatedMcpNames);
        this.#assertAccepting();
      }
      const catalog = await this.#loadCatalog(
        this.#catalog !== undefined && isEmptyModelCatalog(this.#catalog),
      );
      this.#assertAccepting();
      if (isEmptyModelCatalog(catalog) && hasDesktopProfilePatch(this.#options.environment)) {
        throw new AdapterOperationError({
          code: "configurationRequired",
          message: DESKTOP_PROFILE_ISOLATION_MESSAGE,
          retryable: true,
        });
      }
      const permissionModes = await this.#loadPermissionModes(false);
      this.#assertAccepting();
      const createConfiguration =
        input.kind === "create"
          ? resolveCreateConfiguration(input, catalog, permissionModes)
          : undefined;
      try {
        await this.#control.start();
      } catch (error) {
        const failure = toHarnessError(error, "unavailable");
        this.#fail(failure);
        throw new AdapterOperationError(failure);
      }
      this.#assertAccepting();

      if (this.#pendingRevocations.has(sessionId)) {
        await this.#clearSessionEnvironment(sessionId);
        this.#assertAccepting();
      }

      if (input.kind === "create") {
        await this.#createSession(
          sessionId,
          cwd,
          this.#options.isolation?.agentPreset ?? XINGMANG_DSH_AGENT_PRESET,
        );
        this.#assertAccepting();
        if (createConfiguration?.model) {
          await selectModernModel(
            this.#connection,
            this.#control,
            sessionId,
            catalog,
            createConfiguration.model,
            this.#lifetime.signal,
            {
              allowMissingInitialProjection: true,
            },
          );
          this.#assertAccepting();
        }
        if (createConfiguration?.permissionModeId) {
          await selectModernPermissionMode(
            this.#connection,
            this.#control,
            sessionId,
            permissionModes,
            createConfiguration.permissionModeId,
            this.#lifetime.signal,
          );
          this.#assertAccepting();
        }
      }

      journal = await this.#openJournal(sessionId, cwd);
      this.#assertAccepting();
      this.#control.seed(sessionId, journal.projections);
      this.#assertAccepting();
      const openedConfiguration = readModernConfigurationSnapshot({
        control: this.#control,
        sessionId,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: sessionId,
          formatVersion: 1,
          locator: { dshVersion: this.#profile.version },
        }),
        modelCatalog: catalog,
        permissionModes,
      });
      verifyCreateConfiguration(createConfiguration, openedConfiguration);

      this.#assertAccepting();
      const openedSession = new ModernHarnessSession({
        remote: this.#connection,
        journal,
        control: this.#control,
        eventGateway: this.#events,
        modelCatalog: catalog,
        refreshModelCatalog: () => this.#loadCatalog(true),
        permissionModes,
        sessionId,
        ...(this.#options.isolation ? {} : { flushSession: () => this.#connection.flushSession(sessionId) }),
        managedProcessStop: () => this.#faultStopPromise,
        randomUUID: this.#dependencies.randomUUID,
        now: this.#dependencies.now,
        ...(this.#options.toolOutputLimit === undefined
          ? {}
          : { toolOutputLimit: this.#options.toolOutputLimit }),
        ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
        ...(this.#options.maxHistoryBytes === undefined
          ? {}
          : { maxHistoryBytes: this.#options.maxHistoryBytes }),
        ...(this.#options.maxBufferedLiveBytes === undefined
          ? {}
          : { maxBufferedLiveBytes: this.#options.maxBufferedLiveBytes }),
        ...(this.#options.recoveryOpenTimeoutMs === undefined
          ? {}
          : { recoveryOpenTimeoutMs: this.#options.recoveryOpenTimeoutMs }),
        ...(this.#options.promptCorrelationGraceMs === undefined
          ? {}
          : { promptCorrelationGraceMs: this.#options.promptCorrelationGraceMs }),
        ...(this.#options.acceptedCorrelationTimeoutMs === undefined
          ? {}
          : { acceptedCorrelationTimeoutMs: this.#options.acceptedCorrelationTimeoutMs }),
        onClosed: async () => {
          detachControl?.();
          detachControl = undefined;
          try {
            await this.#clearSessionEnvironment(sessionId);
          } finally {
            this.#sessions.delete(openedSession);
            this.#sessionIds.delete(sessionId);
            this.#scheduleIdleCloseIfQuiescent();
          }
        },
      });
      session = openedSession;
      journal = undefined;
      this.#sessions.add(openedSession);
      await this.#startEvents();
      this.#assertAccepting();
      if (input.kind === "resume" && input.permissionModeId) {
        const restored = await openedSession.execute({
          type: "permissionMode.select",
          permissionModeId: input.permissionModeId,
        });
        if (!restored.ok) throw new AdapterOperationError(restored.error);
      }
      return { ok: true, value: openedSession };
    } catch (error) {
      let cleanupFailure: HarnessError | undefined;
      const recordCleanupFailure = (closeError: unknown): void => {
        cleanupFailure = toHarnessError(closeError, "unavailable");
        if (!this.#accepting) {
          this.#openingCleanupFailures.push(closeError);
        }
      };
      if (session) {
        await session.closeForAdapter().catch(recordCleanupFailure);
      }
      await journal?.close().catch(() => undefined);
      if (!session && reservedSessionId) {
        await this.#clearSessionEnvironment(reservedSessionId).catch(recordCleanupFailure);
        detachControl?.();
        this.#sessionIds.delete(reservedSessionId);
      }
      let failure = toHarnessError(error, "nativeFailure");
      if (cleanupFailure) {
        failure = sanitizedHarnessError({
          ...failure,
          message: `${failure.message}; Session cleanup was not confirmed: ${cleanupFailure.message}`,
        });
      }
      return {
        ok: false,
        error: failure,
      };
    }
  }

  async #clearSessionEnvironment(sessionId: string): Promise<void> {
    this.#pendingRevocations.delete(sessionId);
  }

  async #createSession(
    requestedSessionId: string,
    cwd: string,
    agentPreset?: string,
  ): Promise<void> {
    const result = await this.#connection.call<unknown>("session/create", {
      request: {
        sessionId: requestedSessionId,
        cwd,
        ...(agentPreset === undefined ? {} : { agentPreset }),
      },
    });
    if (!result.ok) throw new AdapterOperationError(remoteFailure("session/create", result.error));
    if (
      !isRecord(result.value) ||
      !hasExactOptionalKeys(result.value, ["sessionId"], ["agentPreset"]) ||
      result.value.sessionId !== requestedSessionId ||
      (Object.hasOwn(result.value, "agentPreset") &&
        typeof result.value.agentPreset !== "string") ||
      (agentPreset !== undefined && result.value.agentPreset !== agentPreset)
    ) {
      throw new AdapterOperationError({
        code: "protocolError",
        message: "DeepSeek Harness session/create returned an invalid Session identity",
        retryable: false,
      });
    }
  }

  /** Open a Session created in `cwd`, whose header may record the resolved spelling of it. */
  async #openJournal(sessionId: string, cwd: string): Promise<ModernJournal> {
    const canonicalCwd = await canonicalSessionDirectory(cwd);
    return openModernJournal(
      this.#connection,
      { sessionId, cwd, canonicalCwd },
      this.#journalOptions(),
    );
  }

  #journalOptions(): ModernJournalOptions {
    return {
      profile: this.#profile,
      ...(this.#options.maxEvents === undefined ? {} : { maxEvents: this.#options.maxEvents }),
      ...(this.#options.maxHistoryBytes === undefined
        ? {}
        : { maxHistoryBytes: this.#options.maxHistoryBytes }),
      ...(this.#options.maxBufferedLiveBytes === undefined
        ? {}
        : { maxBufferedLiveBytes: this.#options.maxBufferedLiveBytes }),
      ...(this.#options.recoveryOpenTimeoutMs === undefined
        ? {}
        : { openingTimeoutMs: this.#options.recoveryOpenTimeoutMs }),
      signal: this.#lifetime.signal,
    };
  }

  #loadCatalog(refresh: boolean): Promise<ModernModelCatalogSnapshot> {
    if (!refresh) {
      if (this.#catalog) return Promise.resolve(this.#catalog);
      if (this.#catalogPromise) return this.#catalogPromise;
    } else {
      this.#catalogPromise = undefined;
    }
    const operation = loadModernModelCatalog(this.#connection, this.#profile.version)
      .then((catalog) => {
        this.#catalog = catalog;
        return catalog;
      })
      .finally(() => {
        if (this.#catalogPromise === operation) this.#catalogPromise = undefined;
      });
    this.#catalogPromise = operation;
    return operation;
  }

  #loadPermissionModes(
    refresh: boolean,
  ): Promise<Awaited<ReturnType<typeof loadModernPermissionModeCatalog>>> {
    if (!refresh) {
      if (this.#permissionModesLoaded) {
        return Promise.resolve(this.#permissionModes ?? null);
      }
      if (this.#permissionModesPromise) return this.#permissionModesPromise;
    } else {
      this.#permissionModesPromise = undefined;
    }
    const operation = loadModernPermissionModeCatalog(this.#connection, this.#lifetime.signal)
      .then((catalog) => {
        this.#permissionModes = catalog;
        this.#permissionModesLoaded = true;
        return catalog;
      })
      .finally(() => {
        if (this.#permissionModesPromise === operation) this.#permissionModesPromise = undefined;
      });
    this.#permissionModesPromise = operation;
    return operation;
  }

  #track<T>(operation: Promise<T>): Promise<T> {
    this.#cancelIdleTimer();
    const tracked = operation.finally(() => {
      this.#inflight.delete(tracked);
      this.#scheduleIdleCloseIfQuiescent();
    });
    this.#inflight.add(tracked);
    return tracked;
  }

  async #waitForIsolatedMcpServers(expectedNames: readonly string[]): Promise<void> {
    if (expectedNames.length === 0) return;
    const timeoutMs = this.#options.startupTimeoutMs ?? 30_000;
    const watchAbort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      watchAbort.abort(new Error("Timed out waiting for isolated MCP servers to connect"));
    }, timeoutMs);
    timer.unref?.();

    const combinedSignal = AbortSignal.any([this.#lifetime.signal, watchAbort.signal]);
    try {
      for await (const frame of this.#connection.openStream<unknown>(
        "mcpManager/watch",
        {},
        combinedSignal,
      )) {
        if (!Array.isArray(frame)) continue;
        const byName = new Map<string, Record<string, unknown>>();
        for (const entry of frame) {
          if (isRecord(entry) && typeof entry.name === "string") {
            byName.set(entry.name, entry);
          }
        }
        let allConnected = true;
        for (const name of expectedNames) {
          const entry = byName.get(name);
          const status = entry && isRecord(entry.status) ? entry.status : undefined;
          const state = status && typeof status.state === "string" ? status.state : undefined;
          if (!state || state === "connecting") {
            allConnected = false;
            continue;
          }
          if (state === "connected") {
            continue;
          }
          const detail =
            (status && typeof status.lastError === "string" && status.lastError) ||
            (status && typeof status.reason === "string" && status.reason) ||
            state;
          throw new AdapterOperationError({
            code: "unavailable",
            message: `Isolated MCP server "${name}" failed to become ready (${detail})`,
            retryable: true,
          });
        }
        if (allConnected) {
          watchAbort.abort();
          return;
        }
      }
      if (timedOut) {
        throw new AdapterOperationError({
          code: "unavailable",
          message: `Timed out waiting for isolated MCP servers (${expectedNames.join(", ")})`,
          retryable: true,
        });
      }
    } catch (error) {
      if (timedOut) {
        throw new AdapterOperationError({
          code: "unavailable",
          message: `Timed out waiting for isolated MCP servers (${expectedNames.join(", ")})`,
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (!watchAbort.signal.aborted) {
        watchAbort.abort();
      }
    }
  }

  #assertAccepting(): void {
    if (!this.#accepting) throw new AdapterOperationError(this.#stoppedError());
  }

  #stoppedError(): HarnessError {
    return (
      this.#fault ??
      this.#declaredEventFailure ?? {
        code: "invalidState",
        message: "DeepSeek Harness Adapter is closing",
        retryable: false,
      }
    );
  }

  #inspectionError(error: unknown, stage: string, startedAt: number): HarnessError {
    const normalized = toHarnessError(error, "unavailable");
    const stderrTail = this.#connection.stderrTail;
    return sanitizedHarnessError({
      ...normalized,
      stage,
      durationMs: Math.max(0, this.#dependencies.now() - startedAt),
      ...(normalized.stderrTail || !stderrTail
        ? {}
        : { stderrTail: sanitizeDiagnosticTail(stderrTail) }),
    });
  }

  #notifyFault(error: HarnessError): void {
    if (this.#faultNotified) return;
    this.#faultNotified = true;
    try {
      this.#options.onFault?.(error, () => this.#retire());
    } catch {
      // An outer lifecycle observer cannot disrupt fault cleanup.
    }
  }

  #fail(error: HarnessError): void {
    if (this.#fault || this.#normalClose) return;
    const failure = sanitizedHarnessError(error);
    this.#fault = failure;
    this.#accepting = false;
    this.#lifetime.abort(new Error("DeepSeek Harness Adapter faulted"));
    this.#startFaultClose(failure);
    // Nobody awaits fault cleanup here; its failure belongs to whoever calls close() later.
    this.#closePromise?.catch(() => undefined);
    for (const session of this.#sessions) session.fault(failure);
    this.#notifyFault(failure);
  }

  #sealEventFailure(error: HarnessError): void {
    if (this.#fault || this.#normalClose || this.#declaredEventFailure) return;
    const failure = sanitizedHarnessError(error);
    this.#declaredEventFailure = failure;
    this.#accepting = false;
    this.#lifetime.abort(new Error("DeepSeek Harness event gateway failed"));
    this.#notifyFault(failure);
  }

  #recoverEvents(error: ModernEventGatewayError): void {
    if (!this.#accepting || this.#eventRecovery) return;
    if (this.#eventReplacementUsed) {
      void this.#events.fail(error).catch(() => undefined);
      return;
    }
    this.#eventReplacementUsed = true;
    const recovery = this.#events
      .replace()
      .catch(async (replacementError: unknown) => {
        await this.#events.fail(replacementError).catch(() => undefined);
      })
      .finally(() => {
        if (this.#eventRecovery === recovery) this.#eventRecovery = undefined;
        this.#scheduleIdleCloseIfQuiescent();
      });
    this.#eventRecovery = recovery;
    void recovery;
  }

  async #startEvents(): Promise<void> {
    while (this.#eventRecovery) await this.#eventRecovery;
    this.#assertAccepting();
    await this.#events.start();
  }

  #startFaultClose(failure: HarnessError, failEventsFirst = false): Promise<void> {
    if (!this.#closePromise) {
      const processStop = (async () => {
        if (failEventsFirst) await this.#events.fail(failure).catch(() => undefined);
        await this.#stopAfterFault(this.#fault ?? failure);
      })();
      this.#faultStopPromise = processStop;
      this.#closePromise = processStop.finally(() =>
        Promise.allSettled([...this.#inflight, this.#eventRecovery]),
      );
    }
    return this.#closePromise;
  }

  async #retire(): Promise<void> {
    try {
      await this.close();
    } catch (error) {
      if (!this.#processStopped) {
        throw error;
      }
    }
  }

  async #stopAfterFault(failure: HarnessError): Promise<void> {
    this.#cancelIdleTimer();
    this.#lifetime.abort(new Error("DeepSeek Harness Adapter closed"));
    if (this.#idleClosing) await this.#idleClosing.catch(() => undefined);
    this.#removeConnectionFaultListener();
    const sessions = [...this.#sessions];
    const sessionResults = await Promise.allSettled(
      sessions.map((session) => {
        session.fault(failure);
        return session.waitForFaultCleanup();
      }),
    );
    await this.#events.close().catch(() => undefined);
    await this.#control.close().catch(() => undefined);
    await Promise.allSettled([...this.#opening]);
    const revocationResults = await Promise.allSettled(
      [...this.#pendingRevocations].map((sessionId) => this.#clearSessionEnvironment(sessionId)),
    );
    const [connectionResult] = this.#transportIdleClosed
      ? [{ status: "fulfilled" as const, value: undefined }]
      : await Promise.allSettled([this.#connection.close()]);
    this.#processStopped =
      this.#transportIdleClosed ||
      connectionResult.status === "fulfilled" ||
      this.#connection.processStopped === true;
    throwCleanupFailures(
      [...sessionResults, ...revocationResults, connectionResult],
      this.#openingCleanupFailures,
    );
  }

  async #performNormalClose(): Promise<void> {
    this.#cancelIdleTimer();
    this.#lifetime.abort(new Error("DeepSeek Harness Adapter closed"));
    if (this.#idleClosing) await this.#idleClosing.catch(() => undefined);
    this.#removeConnectionFaultListener();
    const sessions = [...this.#sessions];
    const sessionResults = await Promise.allSettled(sessions.map((session) => session.close()));
    await this.#events.close().catch(() => undefined);
    await this.#control.close().catch(() => undefined);
    await Promise.allSettled([...this.#opening]);
    const revocationResults = await Promise.allSettled(
      [...this.#pendingRevocations].map((sessionId) => this.#clearSessionEnvironment(sessionId)),
    );
    const [connectionResult] = this.#transportIdleClosed
      ? [{ status: "fulfilled" as const, value: undefined }]
      : await Promise.allSettled([this.#connection.close()]);
    this.#processStopped =
      this.#transportIdleClosed ||
      connectionResult.status === "fulfilled" ||
      this.#connection.processStopped === true;
    await Promise.allSettled([...this.#inflight, this.#eventRecovery]);
    throwCleanupFailures(
      [...sessionResults, ...revocationResults, connectionResult],
      this.#openingCleanupFailures,
    );
  }
}

function throwCleanupFailures(
  results: readonly PromiseSettledResult<unknown>[],
  openingFailures: readonly unknown[],
): void {
  const failures = [
    ...new Set([
      ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      ...openingFailures,
    ]),
  ];
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      redactModernCredential(
        `DeepSeek Harness cleanup failed: ${failures
          .map((error) => (error instanceof Error ? error.message : "Cleanup failed"))
          .join("; ")}`,
      ),
    );
  }
}

class AdapterOperationError extends Error {
  constructor(readonly harnessError: HarnessError) {
    super(harnessError.message);
    this.name = "AdapterOperationError";
  }
}

function validateOpen(input: OpenSessionInput): HarnessError | undefined {
  if (typeof input.cwd !== "string" || input.cwd.trim() === "") {
    return {
      code: "invalidRequest",
      message: "DeepSeek Harness requires cwd",
      retryable: false,
    };
  }
  const kind: unknown = input.kind;
  if (kind !== "create" && kind !== "resume" && kind !== "fork" && kind !== "rollbackLastTurn") {
    return {
      code: "unsupported",
      message: `DeepSeek Harness Modern does not support '${String(kind)}'`,
      retryable: false,
    };
  }
  if (
    input.kind === "create" &&
    input.permissionModeId &&
    input.executionPolicy === "unattended-full-access"
  ) {
    return {
      code: "invalidRequest",
      message: "DeepSeek Harness cannot combine an explicit Permission Mode with delegation",
      retryable: false,
    };
  }
  return undefined;
}

interface ResolvedCreateConfiguration {
  readonly model?: DeepSeekModelSelection;
  readonly permissionModeId?: HarnessPermissionModeId;
  readonly unattended: boolean;
}

function verifyCreateConfiguration(
  requested: ResolvedCreateConfiguration | undefined,
  observed: ReturnType<typeof readModernConfigurationSnapshot>,
): void {
  if (!requested) return;
  if (
    requested.model &&
    (observed.model.selection.provider !== requested.model.provider ||
      observed.model.selection.model !== requested.model.model ||
      (requested.model.reasoningEffort !== undefined &&
        observed.model.selection.reasoningEffort !== requested.model.reasoningEffort))
  ) {
    throw new AdapterOperationError({
      code: "nativeFailure",
      message: "DeepSeek Harness did not preserve the requested Model configuration",
      retryable: false,
    });
  }
  if (
    requested.permissionModeId &&
    observed.state.effectivePermissionModeId !== requested.permissionModeId
  ) {
    throw new AdapterOperationError({
      code: "nativeFailure",
      message: "DeepSeek Harness did not preserve the requested Permission Mode",
      retryable: false,
    });
  }
}

function resolveCreateConfiguration(
  input: Extract<OpenSessionInput, { kind: "create" }>,
  modelCatalog: ModernModelCatalogSnapshot,
  permissionModes: HarnessPermissionModeCatalog | null,
): ResolvedCreateConfiguration {
  let model: DeepSeekModelSelection | undefined;
  if (input.model || input.thinkingOptionId) {
    const requestedModel = input.model ?? modelCatalog.catalog.defaultModel;
    if (!requestedModel) {
      throw new AdapterOperationError({
        code: "invalidRequest",
        message: "DeepSeek Harness has no default Model for the requested Thinking option",
        retryable: false,
      });
    }
    model = modernSelectionForModel(modelCatalog, requestedModel, input.thinkingOptionId);
  }

  const unattended = input.executionPolicy === "unattended-full-access";
  const permissionModeId =
    input.permissionModeId ??
    (unattended ? harnessPermissionModeIdSchema.parse(DELEGATION_PERMISSION_PRESET) : undefined);
  if (permissionModeId && !permissionModes?.modes.some(({ id }) => id === permissionModeId)) {
    throw new AdapterOperationError({
      code: permissionModes ? "invalidRequest" : "unsupported",
      message: unattended
        ? "DeepSeek Harness does not expose the required danger-full-access Permission Mode"
        : "DeepSeek Harness Permission Mode is unavailable",
      retryable: false,
    });
  }
  return {
    ...(model ? { model } : {}),
    ...(permissionModeId ? { permissionModeId } : {}),
    unattended,
  };
}

function delegationPermissionIsApplied(_events: readonly unknown[]): boolean {
  return false;
}

function modernSessionId(ref: unknown, operation: "resume" | "roll back"): string {
  const parsed = nativeSessionRefSchema.safeParse(ref);
  if (
    !parsed.success ||
    parsed.data.harnessId !== DEEPSEEK_HARNESS_ID ||
    !sessionLocatorMatches(parsed.data.locator)
  ) {
    throw new AdapterOperationError({
      code: "invalidRequest",
      message: `DeepSeek Harness cannot ${operation} this Native Session Ref`,
      retryable: false,
    });
  }
  return parsed.data.nativeSessionId;
}

/**
 * A Native Session may be reopened after the CLI changed: codexhost only ever wrote no locator
 * (V0 era) or the probed `dshVersion` (V3/V4 eras). DSH migrates the Session to V4 itself and its
 * history must still pass V4 validation; checkpoints stay bound to the exact version.
 */
function sessionLocatorMatches(locator: unknown): boolean {
  return (
    locator === undefined ||
    (isRecord(locator) &&
      Reflect.ownKeys(locator).length === 1 &&
      typeof locator.dshVersion === "string" &&
      isDeepSeekSemVer(locator.dshVersion))
  );
}

function remoteFailure(endpoint: string, failure: ModernRemoteFailure): HarnessError {
  const safe = sanitizeModernRemoteFailure(failure);
  return nativeFailure(safe.code, `DeepSeek Harness ${endpoint} failed: ${safe.message}`);
}

function nativeFailure(nativeCode: string, message: string): HarnessError {
  const code =
    nativeCode === "session/not-found"
      ? "sessionNotFound"
      : nativeCode === "session/agent-busy"
        ? "sessionBusy"
        : nativeCode === "gateway/bad-request" ||
            nativeCode === "session/conflict" ||
            nativeCode === "agent-preset/conflict"
          ? "invalidRequest"
          : nativeCode === "authenticationRequired" || nativeCode.includes("auth")
            ? "authenticationRequired"
            : nativeCode === "notInstalled"
              ? "notInstalled"
              : nativeCode === "processExited"
                ? "processExited"
                : "nativeFailure";
  return sanitizedHarnessError({
    code,
    message,
    retryable: code === "sessionBusy" || code === "processExited",
    diagnostic: nativeCode,
  });
}

function toHarnessError(error: unknown, fallback: HarnessError["code"]): HarnessError {
  if (error instanceof AdapterOperationError) return sanitizedHarnessError(error.harnessError);
  if (error instanceof ModernEventGatewayError) {
    const code =
      error.code === "closed"
        ? "invalidState"
        : error.code === "protocolError" || error.code === "resourceLimit"
          ? "protocolError"
          : error.code === "remoteError"
            ? "nativeFailure"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable",
      diagnostic: error.nativeCode ?? error.code,
    });
  }
  if (error instanceof ModernRemoteConnectionError) {
    if (error.code === "cancelled") {
      return sanitizedHarnessError({
        code: "unavailable",
        message: error.message,
        retryable: true,
        diagnostic: error.nativeCode ?? error.code,
      });
    }
    return sanitizedHarnessError({
      code: error.code,
      message: error.message,
      retryable: error.code === "unavailable" || error.code === "processExited",
      diagnostic: error.nativeCode ?? error.code,
    });
  }
  if (error instanceof ModernControlStoreError) {
    const code =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited" ||
      error.code === "protocolError" ||
      error.code === "unavailable"
        ? error.code
        : error.code === "closed" || error.code === "detached"
          ? "invalidState"
          : error.code === "resourceLimit"
            ? "protocolError"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.code,
    });
  }
  if (
    error instanceof ModernJournalError ||
    error instanceof ModernModelCatalogError ||
    error instanceof ModernPermissionModeError
  ) {
    const code =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited"
        ? error.code
        : error.code === "protocolError" || error.code === "limitExceeded"
          ? "protocolError"
          : "unavailable";
    if (error.code === "remoteError" && error.nativeCode) {
      return nativeFailure(error.nativeCode, error.message);
    }
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.code,
    });
  }
  if (error instanceof ModernHistoryError) {
    return sanitizedHarnessError({
      code: "protocolError",
      message: error.message,
      retryable: false,
      diagnostic: error.code,
    });
  }
  if (error instanceof ModernConfigurationError) {
    return sanitizedHarnessError(modernConfigurationHarnessError(error));
  }
  return sanitizedHarnessError({
    code: fallback,
    message: error instanceof AggregateError ? error.message : "DeepSeek Harness operation failed",
    retryable: fallback === "unavailable" || fallback === "nativeFailure",
  });
}

function sanitizedHarnessError(error: HarnessError): HarnessError {
  return {
    ...error,
    message: redactModernCredential(error.message),
    ...(error.diagnostic
      ? { diagnostic: sanitizeDiagnosticTail(redactModernCredential(error.diagnostic)) }
      : {}),
    ...(error.stderrTail
      ? { stderrTail: sanitizeDiagnosticTail(redactModernCredential(error.stderrTail)) }
      : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactOptionalKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => typeof key === "string" && allowed.has(key))
  );
}
