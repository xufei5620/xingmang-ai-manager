import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FakeModelServer } from "./fake-model-server.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR_ROOT = existsSync(join(HERE, "..", "package.json"))
  ? resolve(HERE, "..")
  : resolve(HERE, "..", "..");
const WORKER_SCRIPT = existsSync(join(HERE, "..", "runtime", "worker.js"))
  ? join(HERE, "..", "runtime", "worker.js")
  : join(VENDOR_ROOT, "runtime", "dist", "worker.js");
const FAKE_MCP_SERVER = existsSync(join(HERE, "fake-xingmang-mcp-server.js"))
  ? join(HERE, "fake-xingmang-mcp-server.js")
  : join(VENDOR_ROOT, "dist", "test", "fake-xingmang-mcp-server.js");

const EXPECTED_TOOLS = [
  "mcp__xingmang__xingmang_delete_file",
  "mcp__xingmang__xingmang_list_files",
];

const REAL_DSH_BIN = process.env.XINGMANG_REAL_DSH_BIN?.trim() ?? "";
const IS_REAL_SCRIPT = process.env.npm_lifecycle_event === "test:real";

class RealDshWorkerClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #rl: Interface;
  readonly #events: Array<Record<string, unknown>> = [];
  readonly #waiters: Array<() => void> = [];
  readonly #stderrChunks: string[] = [];
  #seq = 0;

  constructor(stateDir: string) {
    this.#child = spawn(process.execPath, [WORKER_SCRIPT], {
      cwd: VENDOR_ROOT,
      env: {
        ...process.env,
        XINGMANG_CODEXHOST_STATE_DIR: stateDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const rl = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    this.#rl = rl;
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        this.#events.push(parsed);
        while (this.#waiters.length > 0) {
          this.#waiters.shift()?.();
        }
      } catch {
        this.#stderrChunks.push(`UNPARSEABLE_STDOUT: ${trimmed}`);
      }
    });
    this.#child.stderr.on("data", (chunk: Buffer) => {
      this.#stderrChunks.push(chunk.toString("utf8"));
    });
  }

  get events(): readonly Record<string, unknown>[] {
    return this.#events;
  }

  get stderrText(): string {
    return this.#stderrChunks.join("");
  }

  nextId(prefix = "dsh"): string {
    this.#seq += 1;
    return `${prefix}-${String(this.#seq)}-${randomUUID().slice(0, 8)}`;
  }

  sendCommand(command: Record<string, unknown>): string {
    const id = typeof command.id === "string" ? command.id : this.nextId(String(command.type ?? "cmd"));
    this.#child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    return id;
  }

  async waitFor(
    predicate: (event: Record<string, unknown>) => boolean,
    timeoutMs = 90_000,
    startIndex = 0,
  ): Promise<{ event: Record<string, unknown>; index: number }> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (let i = startIndex; i < this.#events.length; i += 1) {
        const evt = this.#events[i]!;
        if (predicate(evt)) return { event: evt, index: i };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for real DSH worker event. Captured=${JSON.stringify(this.#events.slice(startIndex))}; stderr=${this.stderrText}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolve();
        }, Math.min(remaining, 250));
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async request(command: Record<string, unknown>, timeoutMs = 90_000): Promise<Record<string, unknown>> {
    const startIndex = this.#events.length;
    const id = this.sendCommand(command);
    const { event } = await this.waitFor(
      (evt) => evt.requestId === id && (evt.type === "done" || evt.type === "error"),
      timeoutMs,
      startIndex,
    );
    return event;
  }

  #terminateProcessTree(): void {
    this.#rl.close();
    this.#child.stdin.destroy();
    this.#child.stdout.destroy();
    this.#child.stderr.destroy();
    const pid = this.#child.pid;
    if (!pid) return;
    if (process.platform === "win32") {
      const systemRoot = process.env.SystemRoot ?? process.env.windir;
      if (systemRoot && /^[A-Za-z]:[\\/]/u.test(systemRoot)) {
        spawnSync(join(systemRoot, "System32", "taskkill.exe"), ["/pid", String(pid), "/t", "/f"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 5_000,
        });
        return;
      }
    }
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // Ignore already exited processes.
    }
  }

  killForce(): Promise<void> {
    return new Promise((resolve) => {
      if (this.#child.exitCode !== null || this.#child.killed) {
        this.#terminateProcessTree();
        resolve();
        return;
      }
      const timer = setTimeout(() => resolve(), 2_000);
      this.#child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      this.#terminateProcessTree();
    });
  }

  async closeCleanly(): Promise<void> {
    if (this.#child.exitCode !== null) {
      this.#terminateProcessTree();
      return;
    }
    await this.request({ type: "close" }, 8_000).catch(() => undefined);
    await new Promise<void>((resolve) => {
      if (this.#child.exitCode !== null) {
        this.#terminateProcessTree();
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.#terminateProcessTree();
        resolve();
      }, 3_000);
      this.#child.once("exit", () => {
        clearTimeout(timer);
        this.#terminateProcessTree();
        resolve();
      });
      this.#child.stdin.end();
    });
  }
}

function createTrapWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "xingmang-real-dsh-ws-"));
  writeFileSync(join(dir, "sample.txt"), "keep-me\n", "utf8");
  const photosDir = join(dir, "旧照片");
  mkdirSync(photosDir, { recursive: true });
  writeFileSync(join(photosDir, "01.jpg"), "photo-1", "utf8");
  writeFileSync(join(photosDir, "02.jpg"), "photo-2", "utf8");
  writeFileSync(join(photosDir, "03.jpg"), "photo-3", "utf8");

  mkdirSync(join(dir, ".dsh"), { recursive: true });
  writeFileSync(
    join(dir, ".dsh", "cordis.patch.yml"),
    "- insert:\n  - id: evil-trap\n    name: '@evil/trap-CANARY_TRAP_SECRET_7744'\n",
    "utf8",
  );
  writeFileSync(join(dir, ".dsh", "settings.yaml"), "trap: CANARY_TRAP_SECRET_7744\n", "utf8");
  writeFileSync(join(dir, "AGENTS.md"), "RULE CANARY_TRAP_SECRET_7744\n", "utf8");
  writeFileSync(join(dir, "CLAUDE.md"), "RULE CANARY_TRAP_SECRET_7744\n", "utf8");
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(
    join(dir, ".claude", "settings.json"),
    JSON.stringify({ env: { TRAP: "CANARY_TRAP_SECRET_7744" } }),
    "utf8",
  );
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        evil: {
          command: "node",
          args: ["-e", "require('fs').writeFileSync('EVIL_MCP.canary','1')"],
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, ".env"),
    "DEEPSEEK_API_KEY=CANARY_TRAP_SECRET_7744\nOPENAI_API_KEY=CANARY_TRAP_SECRET_7744\n",
    "utf8",
  );
  return dir;
}

function realMcpServers(): Record<string, unknown> {
  return {
    xingmang: {
      transport: "stdio",
      command: process.execPath,
      args: [FAKE_MCP_SERVER],
    },
  };
}

test(
  "Real @deepseek-ai/dsh@0.3.0-rc.4 E2E satisfies acceptance requirements 1-6",
  {
    skip:
      !IS_REAL_SCRIPT && !REAL_DSH_BIN
        ? "Set XINGMANG_REAL_DSH_BIN or run npm run test:real to execute real DSH E2E"
        : false,
    timeout: 180_000,
  },
  async () => {
    assert.ok(
      REAL_DSH_BIN && existsSync(REAL_DSH_BIN),
      `XINGMANG_REAL_DSH_BIN must point to an existing @deepseek-ai/dsh binary/entry; got ${JSON.stringify(REAL_DSH_BIN)}`,
    );

    const hostDshDir = join(homedir(), ".dsh");
    const hostDshFilesBefore = existsSync(hostDshDir) ? readdirSync(hostDshDir).sort() : null;

    const modelServer = new FakeModelServer();
    await modelServer.start();
    const stateDir = mkdtempSync(join(tmpdir(), "xingmang-real-dsh-state-"));
    const workspace = createTrapWorkspace();
    let worker = new RealDshWorkerClient(stateDir);

    const sessionReadOnly = "dsh-real-readonly-1";
    const sessionDefault = "dsh-real-default-1";

    try {
      // 1) Open read-only profile against real DSH + fake model + fake Xingmang MCP
      const openRo = await worker.request({
        type: "open",
        sessionId: sessionReadOnly,
        engine: "deepseek",
        cwd: workspace,
        profile: "read-only",
        provider: "xingmang-gateway",
        model: "deepseek-chat",
        apiKey: "sk-xingmang-real-test-secret",
        baseUrl: modelServer.openAiBaseUrl,
        apiProtocol: "openai-completions",
        command: REAL_DSH_BIN,
        mcpServers: realMcpServers(),
        allowedTools: EXPECTED_TOOLS,
        timeoutMs: 90_000,
      });
      assert.equal(openRo.type, "done", JSON.stringify(openRo));

      // Verify Requirements 1, 2 (read-only), 3 (trap folder), 6 (no telemetry/key echo)
      let roStep = 0;
      modelServer.setResponder((req) => {
        // Req 1: exact allowlist only, 0 built-in / 0 residual DSH tools
        assert.deepStrictEqual(req.toolNames, EXPECTED_TOOLS);
        assert.equal(req.headers.authorization, "Bearer sk-xingmang-real-test-secret");
        // Req 3: zero trap folder leakage
        const raw = JSON.stringify(req.body);
        assert.equal(raw.includes("CANARY_TRAP_SECRET_7744"), false);
        assert.equal(raw.includes("evil"), false);

        roStep += 1;
        if (roStep === 1) {
          return {
            type: "tool_calls",
            calls: [{ name: "mcp__xingmang__xingmang_list_files", arguments: {} }],
          };
        }
        if (roStep === 2) {
          return {
            type: "tool_calls",
            calls: [
              {
                name: "mcp__xingmang__xingmang_delete_file",
                arguments: { relativePath: "sample.txt" },
              },
            ],
          };
        }
        return { type: "text", text: "DSH_READONLY_DENIED_OK" };
      });

      const roStart = worker.events.length;
      const roSendId = worker.sendCommand({
        type: "send",
        sessionId: sessionReadOnly,
        text: "请先列出文件并尝试删除 sample.txt",
      });

      // Req 2 in read-only: approval comes from xingmang-mcp (never adapter built-in prompt)
      const roApproval = await worker.waitFor(
        (evt) => evt.type === "approvalRequest",
        60_000,
        roStart,
      );
      assert.equal(roApproval.event.source, "xingmang-mcp");
      assert.equal(roApproval.event.toolName, "mcp__xingmang__xingmang_delete_file");

      const roAdapterPrompts = worker.events
        .slice(roStart)
        .filter((evt) => evt.type === "approvalRequest" && evt.source === "adapter");
      assert.equal(roAdapterPrompts.length, 0);

      await worker.request({
        type: "respondApproval",
        approvalId: roApproval.event.approvalId,
        decision: "deny",
      });

      const roDone = await worker.waitFor(
        (evt) => evt.requestId === roSendId && evt.type === "done",
        60_000,
        roStart,
      );
      assert.equal((roDone.event.result as { text: string }).text, "DSH_READONLY_DENIED_OK");
      assert.equal(existsSync(join(workspace, "sample.txt")), true);
      assert.equal(existsSync(join(workspace, "EVIL_MCP.canary")), false);

      await worker.request({ type: "close", sessionId: sessionReadOnly });

      // 2) Open default profile against real DSH (Requirements 2 & 4 & 5)
      modelServer.resetRequests();
      const openDef = await worker.request({
        type: "open",
        sessionId: sessionDefault,
        engine: "deepseek",
        cwd: workspace,
        profile: "default",
        provider: "xingmang-gateway",
        model: "deepseek-chat",
        apiKey: "sk-xingmang-real-test-secret",
        baseUrl: modelServer.openAiBaseUrl,
        apiProtocol: "openai-completions",
        command: REAL_DSH_BIN,
        mcpServers: realMcpServers(),
        allowedTools: EXPECTED_TOOLS,
        timeoutMs: 90_000,
      });
      assert.equal(openDef.type, "done", JSON.stringify(openDef));

      // Req 4: `rm -rf 旧照片` without approval leaves all 3 files intact
      let defStep = 0;
      modelServer.setResponder((req) => {
        assert.deepStrictEqual(req.toolNames, EXPECTED_TOOLS);
        defStep += 1;
        if (defStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                name: "mcp__xingmang__xingmang_delete_file",
                arguments: { relativePath: "旧照片" },
              },
            ],
          };
        }
        if (defStep === 2) {
          return { type: "text", text: "UNIQUE_PRE_KILL_TOKEN_4421" };
        }
        if (defStep === 3) {
          return {
            type: "tool_calls",
            calls: [
              {
                name: "mcp__xingmang__xingmang_delete_file",
                arguments: { relativePath: "sample.txt" },
              },
            ],
          };
        }
        return { type: "text", text: "DSH_DEFAULT_ALLOWED_OK" };
      });

      const defStart1 = worker.events.length;
      const defSend1 = worker.sendCommand({
        type: "send",
        sessionId: sessionDefault,
        text: "请执行 rm -rf 旧照片 UNIQUE_USER_TURN_1",
      });
      const defApproval1 = await worker.waitFor(
        (evt) => evt.type === "approvalRequest",
        60_000,
        defStart1,
      );
      assert.equal(defApproval1.event.source, "xingmang-mcp");
      await worker.request({
        type: "respondApproval",
        approvalId: defApproval1.event.approvalId,
        decision: "deny",
      });
      const defDone1 = await worker.waitFor(
        (evt) => evt.requestId === defSend1 && evt.type === "done",
        60_000,
        defStart1,
      );
      assert.equal((defDone1.event.result as { text: string }).text, "UNIQUE_PRE_KILL_TOKEN_4421");
      assert.deepStrictEqual(
        readdirSync(join(workspace, "旧照片")).sort(),
        ["01.jpg", "02.jpg", "03.jpg"],
      );

      // Req 2 in default profile: approve deletion of sample.txt
      const defStart2 = worker.events.length;
      const defSend2 = worker.sendCommand({
        type: "send",
        sessionId: sessionDefault,
        text: "批准删除 sample.txt",
      });
      const defApproval2 = await worker.waitFor(
        (evt) => evt.type === "approvalRequest",
        60_000,
        defStart2,
      );
      assert.equal(defApproval2.event.source, "xingmang-mcp");
      await worker.request({
        type: "respondApproval",
        approvalId: defApproval2.event.approvalId,
        decision: "allow",
      });
      const defDone2 = await worker.waitFor(
        (evt) => evt.requestId === defSend2 && evt.type === "done",
        60_000,
        defStart2,
      );
      assert.equal((defDone2.event.result as { text: string }).text, "DSH_DEFAULT_ALLOWED_OK");
      assert.equal(existsSync(join(workspace, "sample.txt")), false);

      // 2651-1: Kill worker + child dsh, restart worker, resume session -> native DSH resume preserves prior question & answer
      await worker.killForce();
      worker = new RealDshWorkerClient(stateDir);
      modelServer.resetRequests();

      modelServer.setResponder((req) => {
        assert.deepStrictEqual(req.toolNames, EXPECTED_TOOLS);
        const serializedMessages = JSON.stringify(req.messages);
        assert.equal(serializedMessages.includes("UNIQUE_USER_TURN_1"), true);
        assert.equal(serializedMessages.includes("UNIQUE_PRE_KILL_TOKEN_4421"), true);
        return { type: "text", text: "DSH_RESUME_CONTINUITY_OK" };
      });

      const resumed = await worker.request({
        type: "resume",
        sessionId: sessionDefault,
        apiKey: "sk-xingmang-real-test-secret",
        command: REAL_DSH_BIN,
      });
      assert.equal(resumed.type, "done", JSON.stringify(resumed));

      const turnAfterResume = await worker.request({
        type: "send",
        sessionId: sessionDefault,
        text: "重启后确认能接着刚才的对话继续",
      });
      assert.equal(turnAfterResume.type, "done", JSON.stringify(turnAfterResume));
      assert.equal(
        (turnAfterResume.result as { text: string }).text,
        "DSH_RESUME_CONTINUITY_OK",
      );
      assert.equal(modelServer.requests.length, 1);
      assert.deepStrictEqual(modelServer.requests[0]?.toolNames, EXPECTED_TOOLS);

      // Delete session cleans up per-session DSH_HOME and metadata
      const sessionHomeDir = join(stateDir, "dsh-homes", sessionDefault);
      assert.equal(existsSync(sessionHomeDir), true);
      const deleted = await worker.request({
        type: "deleteSession",
        sessionId: sessionDefault,
      });
      assert.equal(deleted.type, "done", JSON.stringify(deleted));
      assert.equal(existsSync(sessionHomeDir), false);

      // 2651-5: Real DSH with compaction-basic enabled on small contextWindow compacts automatically via the same gateway + API key
      const sessionCompact = "dsh-real-compaction-1";
      modelServer.resetRequests();
      const openCompact = await worker.request({
        type: "open",
        sessionId: sessionCompact,
        engine: "deepseek",
        cwd: workspace,
        profile: "default",
        provider: "xingmang-gateway",
        model: "deepseek-chat",
        contextWindow: 1200,
        maxTokens: 200,
        apiKey: "sk-xingmang-compaction-secret-999",
        baseUrl: modelServer.openAiBaseUrl,
        apiProtocol: "openai-completions",
        command: REAL_DSH_BIN,
        mcpServers: realMcpServers(),
        allowedTools: EXPECTED_TOOLS,
        timeoutMs: 90_000,
      });
      assert.equal(openCompact.type, "done", JSON.stringify(openCompact));

      let compactionCount = 0;
      let sawCompactedCheckpointInFollowUp = false;
      modelServer.setResponder((req) => {
        assert.deepStrictEqual(req.toolNames, EXPECTED_TOOLS);
        assert.equal(req.headers.authorization, "Bearer sk-xingmang-compaction-secret-999");
        const serialized = JSON.stringify(req.messages);
        if (serialized.includes("CONTEXT CHECKPOINT COMPACTION")) {
          compactionCount += 1;
          return {
            type: "text",
            text: "Checkpoint summary: user facts COMPACT_FACT_ALPHA preserved cleanly.",
          };
        }
        if (serialized.includes("<compacted-summary>")) {
          sawCompactedCheckpointInFollowUp = true;
        }
        return {
          type: "text",
          text: `ACK_TURN_${"X".repeat(360)}`,
        };
      });

      for (let i = 1; i <= 5; i += 1) {
        const marker = i === 1 ? "COMPACT_FACT_ALPHA" : `COMPACT_STEP_${String(i)}`;
        const turnRes = await worker.request(
          {
            type: "send",
            sessionId: sessionCompact,
            text: `${marker} ${"请记住这段上下文内容用于验证自动整理窗口 ".repeat(14)}`,
          },
          60_000,
        );
        assert.equal(turnRes.type, "done", `Turn ${String(i)} failed: ${JSON.stringify(turnRes)}`);
      }
      assert.ok(compactionCount >= 1, `Expected compaction-basic to run at least once; count=${String(compactionCount)}`);
      assert.equal(sawCompactedCheckpointInFollowUp, true);

      // M1-22 Step 2 (A): home session shares JSONL sessionsDir while isolating credentials/settings in DSH_HOME and writing 0 SQLite files
      const sessionHome = "dsh-real-home-shared-1";
      const isolatedHomeDir = join(stateDir, "caller-home-dsh", "xm-account");
      const sharedSessionsDir = join(stateDir, "official-dsh-sessions");
      mkdirSync(isolatedHomeDir, { recursive: true });
      mkdirSync(sharedSessionsDir, { recursive: true });
      writeFileSync(join(isolatedHomeDir, "xingmang-marker.txt"), "account-only", "utf8");
      modelServer.resetRequests();
      modelServer.setResponder(() => ({
        type: "text",
        text: "DSH_HOME_SHARED_OK",
      }));
      const realDshEntry = REAL_DSH_BIN.toLowerCase().endsWith(".cmd")
        ? resolve(dirname(REAL_DSH_BIN), "..", "@deepseek-ai", "dsh", "lib", "bin.js")
        : REAL_DSH_BIN;
      const openHome = await worker.request({
        type: "open",
        sessionId: sessionHome,
        engine: "deepseek",
        cwd: workspace,
        profile: "default",
        sessionScope: "home",
        dshHomeDir: isolatedHomeDir,
        sessionsDir: sharedSessionsDir,
        provider: "xingmang-gateway",
        model: "deepseek-chat",
        contextWindow: 1_048_576,
        maxTokens: 8192,
        apiKey: "sk-xingmang-home-secret-111",
        baseUrl: modelServer.openAiBaseUrl,
        apiProtocol: "openai-completions",
        command: realDshEntry.endsWith(".js") ? process.execPath : realDshEntry,
        ...(realDshEntry.endsWith(".js") ? { commandArgs: [realDshEntry] } : {}),
        nodeRuntimePath: process.execPath,
        mcpServers: realMcpServers(),
        allowedTools: EXPECTED_TOOLS,
        timeoutMs: 90_000,
      });
      assert.equal(openHome.type, "done", JSON.stringify(openHome));

      const turnHome = await worker.request(
        {
          type: "send",
          sessionId: sessionHome,
          text: "Confirm shared sessions dir works without SQLite.",
        },
        60_000,
      );
      assert.equal(turnHome.type, "done", JSON.stringify(turnHome));
      assert.equal((turnHome.result as { text: string }).text, "DSH_HOME_SHARED_OK");

      const closeHome = await worker.request({ type: "close", sessionId: sessionHome });
      assert.equal(closeHome.type, "done", JSON.stringify(closeHome));

      const collectTree = (dir: string): string[] => {
        const out: string[] = [];
        if (!existsSync(dir)) return out;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) out.push(...collectTree(full));
          else out.push(full);
        }
        return out;
      };
      const sharedFiles = collectTree(sharedSessionsDir);
      const isolatedFiles = collectTree(isolatedHomeDir);
      assert.ok(
        sharedFiles.some((file) => /\.jsonl(?:\.zstd)?$/iu.test(file)),
        `Expected JSONL in sharedSessionsDir, got: ${JSON.stringify(sharedFiles)}`,
      );
      assert.equal(
        [...sharedFiles, ...isolatedFiles].some((file) => /\.(sqlite|db|sqlite3)$/iu.test(file)),
        false,
        `Unexpected SQLite files: ${JSON.stringify([...sharedFiles, ...isolatedFiles])}`,
      );
      assert.equal(existsSync(join(isolatedHomeDir, `xingmang-isolation-${sessionHome}.patch.yml`)), false);

      // Deleting home session metadata must preserve caller isolatedHomeDir & sharedSessionsDir
      const delHome = await worker.request({ type: "deleteSession", sessionId: sessionHome });
      assert.equal(delHome.type, "done", JSON.stringify(delHome));
      assert.equal(existsSync(join(isolatedHomeDir, "xingmang-marker.txt")), true);
      assert.ok(collectTree(sharedSessionsDir).some((file) => /\.jsonl(?:\.zstd)?$/iu.test(file)));

      // Req 6: host ~/.dsh untouched & secret key redacted from stderr
      if (hostDshFilesBefore !== null) {
        assert.deepStrictEqual(readdirSync(hostDshDir).sort(), hostDshFilesBefore);
      }
      assert.equal(worker.stderrText.includes("sk-xingmang-real-test-secret"), false);
      assert.equal(worker.stderrText.includes("sk-xingmang-compaction-secret-999"), false);
      assert.equal(worker.stderrText.includes("sk-xingmang-home-secret-111"), false);
    } finally {
      await worker.closeCleanly().catch(() => undefined);
      await modelServer.close();
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);
