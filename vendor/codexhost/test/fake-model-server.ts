import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface RecordedModelRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Record<string, unknown>;
  readonly toolNames: readonly string[];
  readonly systemText: string;
  readonly messages: readonly unknown[];
}

export type FakeModelTurnAction =
  | {
      readonly type: "text";
      readonly text: string;
    }
  | {
      readonly type: "tool_calls";
      readonly calls: readonly {
        readonly id?: string;
        readonly name: string;
        readonly arguments: Record<string, unknown>;
      }[];
    };

export type FakeModelResponder = (
  request: RecordedModelRequest,
  requestIndex: number,
) => FakeModelTurnAction | Promise<FakeModelTurnAction>;

export class FakeModelServer {
  #server: Server | null = null;
  #baseUrl = "";
  #requests: RecordedModelRequest[] = [];
  #responder: FakeModelResponder = () => ({ type: "text", text: "ok" });

  setResponder(responder: FakeModelResponder): void {
    this.#responder = responder;
  }

  resetRequests(): void {
    this.#requests = [];
  }

  get requests(): readonly RecordedModelRequest[] {
    return this.#requests;
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  get openAiBaseUrl(): string {
    return `${this.#baseUrl}/v1`;
  }

  async start(): Promise<void> {
    if (this.#server) return;
    const server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("FakeModelServer failed to bind TCP port");
    }
    this.#server = server;
    this.#baseUrl = `http://127.0.0.1:${String(address.port)}`;
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    const rawBody = await readBody(req);
    let body: Record<string, unknown> = {};
    try {
      body = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    if (req.method === "GET" && (urlPath === "/v1/models" || urlPath === "/models")) {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }

    const toolNames = extractSortedToolNames(body.tools);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const systemText = extractSystemText(body.system, messages);
    const recorded: RecordedModelRequest = {
      method: req.method ?? "POST",
      path: urlPath,
      headers: req.headers,
      body,
      toolNames,
      systemText,
      messages,
    };
    const index = this.#requests.length;
    this.#requests.push(recorded);

    const reply = await this.#responder(recorded, index);
    const model = typeof body.model === "string" ? body.model : "fake-model";
    const stream = body.stream === true;
    const estimatedInputTokens = Math.max(
      10,
      Math.ceil((JSON.stringify(messages).length + systemText.length) / 3),
    );
    const estimatedOutputTokens =
      reply.type === "text"
        ? Math.max(5, Math.ceil(reply.text.length / 3))
        : Math.max(5, Math.ceil(JSON.stringify(reply.calls).length / 3));

    if (urlPath.endsWith("/messages")) {
      this.#writeAnthropicResponse(
        res,
        model,
        stream,
        reply,
        estimatedInputTokens,
        estimatedOutputTokens,
      );
      return;
    }
    this.#writeOpenAiResponse(
      res,
      model,
      stream,
      reply,
      estimatedInputTokens,
      estimatedOutputTokens,
    );
  }

  #writeOpenAiResponse(
    res: ServerResponse,
    model: string,
    stream: boolean,
    reply: FakeModelTurnAction,
    promptTokens: number,
    completionTokens: number,
  ): void {
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };
    const id = `chatcmpl-${String(this.#requests.length)}`;
    if (!stream) {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      if (reply.type === "text") {
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: reply.text },
                finish_reason: "stop",
              },
            ],
            usage,
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: reply.calls.map((call, idx) => ({
                    id: call.id ?? `call_${String(idx + 1)}`,
                    type: "function",
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.arguments),
                    },
                  })),
                },
                finish_reason: "tool_calls",
              },
            ],
            usage,
          }),
        );
      }
      return;
    }

    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-cache");

    const sendChunk = (chunk: unknown): void => {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const base = {
      id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
    };

    if (reply.type === "text") {
      sendChunk({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant", content: reply.text }, finish_reason: null }],
      });
      sendChunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage,
      });
    } else {
      sendChunk({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: null,
              tool_calls: reply.calls.map((call, idx) => ({
                index: idx,
                id: call.id ?? `call_${String(this.#requests.length)}_${String(idx + 1)}`,
                type: "function",
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.arguments),
                },
              })),
            },
            finish_reason: null,
          },
        ],
      });
      sendChunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage,
      });
    }

    res.write("data: [DONE]\n\n");
    res.end();
  }

  #writeAnthropicResponse(
    res: ServerResponse,
    model: string,
    stream: boolean,
    reply: FakeModelTurnAction,
    inputTokens: number,
    outputTokens: number,
  ): void {
    const id = `msg_${String(this.#requests.length)}`;
    const content =
      reply.type === "text"
        ? [{ type: "text", text: reply.text }]
        : reply.calls.map((call, idx) => ({
            type: "tool_use",
            id: call.id ?? `toolu_${String(this.#requests.length)}_${String(idx + 1)}`,
            name: call.name,
            input: call.arguments,
          }));
    const stopReason = reply.type === "text" ? "end_turn" : "tool_use";

    if (!stream) {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id,
          type: "message",
          role: "assistant",
          model,
          content,
          stop_reason: stopReason,
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        }),
      );
      return;
    }

    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    const writeEvent = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent("message_start", {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    });

    if (reply.type === "text") {
      writeEvent("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      writeEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: reply.text },
      });
      writeEvent("content_block_stop", { type: "content_block_stop", index: 0 });
    } else {
      for (const [idx, call] of reply.calls.entries()) {
        writeEvent("content_block_start", {
          type: "content_block_start",
          index: idx,
          content_block: {
            type: "tool_use",
            id: call.id ?? `toolu_${String(this.#requests.length)}_${String(idx + 1)}`,
            name: call.name,
            input: {},
          },
        });
        writeEvent("content_block_delta", {
          type: "content_block_delta",
          index: idx,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) },
        });
        writeEvent("content_block_stop", { type: "content_block_stop", index: idx });
      }
    }

    writeEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: outputTokens },
    });
    writeEvent("message_stop", { type: "message_stop" });
    res.end();
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractSortedToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const tool of tools) {
    if (typeof tool !== "object" || tool === null) continue;
    const record = tool as Record<string, unknown>;
    if (typeof record.name === "string" && record.name) {
      names.push(record.name);
      continue;
    }
    if (
      typeof record.function === "object" &&
      record.function !== null &&
      typeof (record.function as Record<string, unknown>).name === "string"
    ) {
      names.push((record.function as { name: string }).name);
    }
  }
  return [...names].sort();
}

function extractSystemText(system: unknown, messages: readonly unknown[]): string {
  const parts: string[] = [];
  if (typeof system === "string") {
    parts.push(system);
  } else if (Array.isArray(system)) {
    for (const block of system) {
      if (typeof block === "object" && block !== null && "text" in block) {
        parts.push(String((block as { text: unknown }).text));
      }
    }
  }
  for (const msg of messages) {
    if (typeof msg !== "object" || msg === null) continue;
    const record = msg as Record<string, unknown>;
    if (record.role === "system" || record.role === "developer") {
      parts.push(
        typeof record.content === "string" ? record.content : JSON.stringify(record.content),
      );
    }
  }
  return parts.join("\n");
}
