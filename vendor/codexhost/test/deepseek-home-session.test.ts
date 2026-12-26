import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEEPSEEK_V4_PROFILE,
  ModernHarnessSession,
  normalizeDeepSeekModelCatalog,
  type DeepSeekModelProviderGroup,
  type ModernEventDelivery,
  type ModernEventSink,
  type ModernJournal,
  type ModernJournalLiveItem,
  type ModernModelCatalogSnapshot,
  type ModernSessionControl,
} from "@codexhost/adapter-deepseek-harness";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";

function createTestModelCatalog(): ModernModelCatalogSnapshot {
  const groups: DeepSeekModelProviderGroup[] = [
    {
      id: "xingmang-gateway",
      name: "Xingmang",
      models: [{ id: "deepseek-chat", name: "deepseek-chat" }],
    },
  ];
  const defaultSelection = { provider: "xingmang-gateway", model: "deepseek-chat" };
  const normalized = normalizeDeepSeekModelCatalog(groups, defaultSelection);
  return {
    catalog: normalized.catalog,
    index: normalized.index,
    defaultSelection,
    routableProviders: ["xingmang-gateway"],
    groups,
  };
}

class LiveQueue {
  readonly #items: Array<IteratorResult<ModernJournalLiveItem>> = [];
  readonly #waiters: Array<(res: IteratorResult<ModernJournalLiveItem>) => void> = [];
  #closed = false;

  push(item: ModernJournalLiveItem): void {
    if (this.#closed) return;
    const res: IteratorResult<ModernJournalLiveItem> = { done: false, value: item };
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter(res);
    } else {
      this.#items.push(res);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.({ done: true, value: undefined });
    }
  }

  iterable(): AsyncIterable<ModernJournalLiveItem> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const existing = this.#items.shift();
          if (existing) return Promise.resolve(existing);
          if (this.#closed) return Promise.resolve({ done: true, value: undefined });
          return new Promise((resolve) => {
            this.#waiters.push(resolve);
          });
        },
        return: () => {
          this.close();
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
  }
}

function createFakeControl(sessionId: string): ModernSessionControl {
  return {
    snapshot: (targetSessionId) =>
      targetSessionId === sessionId
        ? {
            modelSelection: {
              seq: 0,
              value: {
                lastUsed: { provider: "xingmang-gateway", model: "deepseek-chat" },
                next: null,
              },
            },
          }
        : undefined,
    waitFor: async () => ({
      seq: 0,
      value: {
        lastUsed: { provider: "xingmang-gateway", model: "deepseek-chat" },
        next: null,
      },
    }),
    seed: () => undefined,
    subscribe: () => () => undefined,
  };
}

function createSessionHarness(sessionId: string, cwd: string) {
  const queue = new LiveQueue();
  const promptCalls: Array<Record<string, unknown>> = [];
  const uploadedFiles: Array<{ sessionId: string; name?: string; text: string }> = [];
  let attachedSink: ModernEventSink | undefined;
  let seqCounter = 0;

  const journal: ModernJournal = {
    profile: DEEPSEEK_V4_PROFILE,
    header: {
      version: 4,
      id: sessionId,
      createdAt: 1_700_000_000_000,
      cwd,
      isSeeded: false,
    },
    cursor: -1,
    projections: { asOfSeq: -1, values: {} },
    events: [],
    live: queue.iterable(),
    close: async () => {
      queue.close();
    },
  };

  const session = new ModernHarnessSession({
    sessionId,
    journal,
    control: createFakeControl(sessionId),
    modelCatalog: createTestModelCatalog(),
    permissionModes: null,
    remote: {
      call: async <T>(endpoint: string, args: Readonly<Record<string, unknown>>) => {
        if (endpoint === "session/prompt") {
          const req = args.request as Record<string, unknown>;
          promptCalls.push(req);
          return { ok: true, value: { accepted: true } as T };
        }
        return { ok: true, value: {} as T };
      },
      openStream: () => {
        throw new Error("not used in unit mock");
      },
      uploadFileBinary: async (sid, bytes, name) => {
        uploadedFiles.push({
          sessionId: sid,
          ...(name ? { name } : {}),
          text: Buffer.from(bytes).toString("utf8"),
        });
        return `receipt-${String(uploadedFiles.length)}`;
      },
    },
    eventGateway: {
      attach: (_sid: string, sink: ModernEventSink) => {
        attachedSink = sink;
        return async () => undefined;
      },
    } as never,
    onClosed: () => {
      queue.close();
    },
  });

  const outputs: HarnessOutput[] = [];
  const waiters: Array<() => void> = [];
  const drainPromise = (async () => {
    for await (const output of session.outputs) {
      outputs.push(output);
      while (waiters.length > 0) waiters.shift()?.();
    }
  })();

  async function waitForOutput<T extends HarnessOutput>(
    predicate: (out: HarnessOutput) => out is T,
    timeoutMs = 5_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (const out of outputs) {
        if (predicate(out)) return out;
      }
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error(`Timed out waiting for output: ${JSON.stringify(outputs)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(rem, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  function pushJournalEvent(
    type: string,
    data: Record<string, unknown>,
    surfaceOp?: "append",
  ): number {
    const seq = seqCounter++;
    queue.push({
      type,
      seq,
      time: 1_700_000_000_100 + seq,
      data: data as never,
      ...(surfaceOp ? { surfaceOp } : {}),
    });
    return seq;
  }

  return {
    session,
    queue,
    outputs,
    promptCalls,
    uploadedFiles,
    getSink: () => {
      assert.ok(attachedSink, "Expected sink to be attached");
      return attachedSink;
    },
    pushJournalEvent,
    waitForOutput,
    finish: async () => {
      queue.close();
      await session.close().catch(() => undefined);
      await drainPromise.catch(() => undefined);
    },
  };
}

test("PR 2681: ModernHarnessSession encodes attachments, bridges approval arguments & intent:approval, and avoids fabricating question defaults", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "xm-dsh-modern-sess-"));
  const imagePath = join(tempDir, "preview.png");
  const filePath = join(tempDir, "spec.txt");
  writeFileSync(imagePath, Buffer.from("fake-png-binary"));
  writeFileSync(filePath, "hello attachment content", "utf8");

  const h = createSessionHarness("sess-modern-home-1", tempDir);
  try {
    const turnId = hostTurnIdSchema.parse("turn-modern-1");
    const startRes = await h.session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "inspect both files" }],
      attachments: [
        { type: "image", path: imagePath, mimeType: "image/png", name: "preview.png" },
        { type: "file", path: filePath, mimeType: "text/plain", name: "spec.txt" },
      ],
    });
    assert.equal(startRes.ok, true);
    assert.equal(h.uploadedFiles.length, 1);
    assert.equal(h.uploadedFiles[0]?.text, "hello attachment content");
    assert.equal(h.uploadedFiles[0]?.name, "spec.txt");
    assert.equal(h.promptCalls.length, 1);
    assert.deepEqual(h.promptCalls[0]?.content, [
      { type: "text", text: "inspect both files" },
      {
        type: "image",
        mediaType: "image/png",
        data: Buffer.from("fake-png-binary").toString("base64"),
        name: "preview.png",
      },
      { type: "file", receiptId: "receipt-1" },
    ]);

    const requestId = h.promptCalls[0]?.requestId as string;
    h.pushJournalEvent("turn/start", { turn: 1 });
    h.pushJournalEvent(
      "user/message",
      {
        id: "user-1",
        role: "user",
        content: [{ type: "text", text: "inspect both files" }],
        source: { kind: "user", rpcId: requestId },
      },
      "append",
    );
    h.pushJournalEvent("step/start", { turn: 1, step: 1 });
    const toolArgsJson = JSON.stringify({
      file_path: "src/app.ts",
      old_string: "before",
      new_string: "after",
    });
    h.pushJournalEvent(
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: {
          id: "assistant-1",
          role: "assistant",
          content: [{ type: "tool-call", id: "call-edit-1", name: "edit", arguments: toolArgsJson }],
          source: { kind: "model", provider: "xingmang-gateway", model: "deepseek-chat" },
        },
        stream: [],
      },
      "append",
    );
    h.pushJournalEvent("tool/call", {
      turn: 1,
      step: 1,
      callId: "call-edit-1",
      name: "edit",
      arguments: toolArgsJson,
    });

    await h.waitForOutput(
      (o): o is Extract<HarnessOutput, { kind: "event" }> =>
        o.kind === "event" && o.event.type === "item.started" && o.event.item.type === "toolExecution",
    );

    // 1) Approval delivery carries real toolName, callId, parsed arguments & summary
    const approvalOutcomes: string[] = [];
    const approvalDelivery: ModernEventDelivery = {
      type: "approval",
      eventId: "evt-appr-1",
      sessionId: "sess-modern-home-1",
      request: {
        toolName: "edit",
        callId: "call-edit-1",
      },
      respond: async (outcome) => {
        approvalOutcomes.push(outcome);
      },
    };
    h.getSink().onDelivery(approvalDelivery);
    const apprOut = await h.waitForOutput(
      (o): o is Extract<HarnessOutput, { kind: "interaction" }> =>
        o.kind === "interaction" &&
        o.interaction.type === "approval" &&
        o.interaction.callId === "call-edit-1",
    );
    assert.equal(apprOut.interaction.type, "approval");
    assert.equal(apprOut.interaction.toolName, "edit");
    assert.equal(apprOut.interaction.callId, "call-edit-1");
    assert.deepEqual(apprOut.interaction.arguments, {
      file_path: "src/app.ts",
      old_string: "before",
      new_string: "after",
    });
    assert.ok(apprOut.interaction.description?.includes("src/app.ts"));
    await h.session.execute({
      type: "interaction.respond",
      interactionId: apprOut.interaction.interactionId,
      response: { type: "approval", actionId: "allow-once" },
    });
    assert.deepEqual(approvalOutcomes, ["allowed-once"]);

    // 2) intent: approval question maps to approval interaction without always option
    const intentAnswers: unknown[] = [];
    h.getSink().onDelivery({
      type: "question",
      eventId: "evt-qappr-1",
      sessionId: "sess-modern-home-1",
      request: {
        questions: [
          {
            id: "q-perm-1",
            header: "外部路径访问",
            question: "是否允许写入配置?",
            detail: "写入项目内配置文件",
            intent: { kind: "approval", approve: "允许一次", reject: "拒绝", always: "总是允许" },
          },
        ],
      },
      respond: async (answer) => {
        intentAnswers.push(answer);
      },
      reject: async () => {
        intentAnswers.push("rejected");
      },
    });
    const intentOut = await h.waitForOutput(
      (o): o is Extract<HarnessOutput, { kind: "interaction" }> =>
        o.kind === "interaction" &&
        o.interaction.type === "approval" &&
        o.interaction.title === "是否允许写入配置?",
    );
    assert.equal(intentOut.interaction.type, "approval");
    assert.deepEqual(
      intentOut.interaction.actions.map((a) => a.effect),
      ["allowOnce", "deny"],
    );
    await h.session.execute({
      type: "interaction.respond",
      interactionId: intentOut.interaction.interactionId,
      response: { type: "approval", actionId: "reject" },
    });
    assert.deepEqual(intentAnswers, [{ answers: [{ id: "q-perm-1", selected: ["拒绝"] }] }]);

    // 3) Interactive question forwards cancelled without fabricating defaults
    const userAnswers: unknown[] = [];
    h.getSink().onDelivery({
      type: "question",
      eventId: "evt-quser-1",
      sessionId: "sess-modern-home-1",
      request: {
        questions: [
          {
            id: "q-mode-1",
            header: "运行模式",
            question: "请选择模式",
            options: [{ label: "快速" }, { label: "完整" }],
          },
        ],
      },
      respond: async (answer) => {
        userAnswers.push(answer);
      },
      reject: async () => {
        userAnswers.push("cancelled");
      },
    });
    const questionOut = await h.waitForOutput(
      (o): o is Extract<HarnessOutput, { kind: "interaction" }> =>
        o.kind === "interaction" && o.interaction.type === "question",
    );
    assert.equal(questionOut.interaction.type, "question");
    await h.session.execute({
      type: "interaction.respond",
      interactionId: questionOut.interaction.interactionId,
      response: { type: "question", answers: {}, cancelled: true },
    });
    assert.deepEqual(userAnswers, ["cancelled"]);
  } finally {
    await h.finish();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
