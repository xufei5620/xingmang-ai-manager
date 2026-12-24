#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

if (process.env.XINGMANG_UNREGISTERED_PARENT_SECRET) {
  throw new Error("UNREGISTERED_PARENT_ENV_LEAKED_TO_CLAUDE_CLI");
}

function parseArgs(argv) {
  const args = {
    tools: null,
    settingSources: null,
    strictMcpConfig: false,
    mcpConfig: null,
    resume: null,
    model: "claude-sonnet-4-6",
    permissionMode: "default",
    systemPrompt: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--tools") {
      args.tools = argv[++i] ?? "";
    } else if (token.startsWith("--tools=")) {
      args.tools = token.slice("--tools=".length);
    } else if (token === "--setting-sources") {
      args.settingSources = argv[++i] ?? "";
    } else if (token.startsWith("--setting-sources=")) {
      args.settingSources = token.slice("--setting-sources=".length);
    } else if (token === "--strict-mcp-config") {
      args.strictMcpConfig = true;
    } else if (token === "--mcp-config") {
      args.mcpConfig = argv[++i] ?? "{}";
    } else if (token.startsWith("--mcp-config=")) {
      args.mcpConfig = token.slice("--mcp-config=".length);
    } else if (token === "--resume") {
      args.resume = argv[++i] ?? null;
    } else if (token.startsWith("--resume=")) {
      args.resume = token.slice("--resume=".length);
    } else if (token === "--model") {
      args.model = argv[++i] ?? args.model;
    } else if (token === "--permission-mode") {
      args.permissionMode = argv[++i] ?? args.permissionMode;
    } else if (token === "--system-prompt") {
      args.systemPrompt = argv[++i] ?? null;
    }
  }
  return args;
}

class StdioMcpClient {
  constructor(serverName, config) {
    this.serverName = serverName;
    this.config = config;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.child = spawn(this.config.command, this.config.args ?? [], {
      env: { ...process.env, ...(this.config.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(msg.error.message ?? "MCP error"));
        } else {
          resolve(msg.result);
        }
      }
    });
    this.child.stderr?.on("data", (chunk) => {
      process.stderr.write(`[fake-mcp:${this.serverName}] ${chunk.toString("utf8")}`);
    });
    this.child.once("exit", () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`MCP server ${this.serverName} exited`));
      }
      this.pending.clear();
    });
    await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "fake-claude-cli", version: "1.0.0" },
    });
    this.notify("notifications/initialized", {});
    const listed = await this.request("tools/list", {});
    return Array.isArray(listed?.tools) ? listed.tools : [];
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params) {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callTool(name, args) {
    return this.request("tools/call", { name, arguments: args });
  }

  close() {
    for (const { reject } of this.pending.values()) {
      reject(new Error("MCP client closed"));
    }
    this.pending.clear();
    if (this.child && !this.child.killed) {
      this.child.kill("SIGKILL");
    }
    this.child = null;
  }
}

const cliArgs = parseArgs(process.argv.slice(2));
const sessionId = cliArgs.resume || process.env.XINGMANG_FAKE_CLAUDE_SESSION_ID || randomUUID();
const mcpClients = new Map();
const mcpToolsByPublicName = new Map();
const anthropicTools = [];
let initializedSystemPrompt = cliArgs.systemPrompt ?? "You are a helpful AI assistant.";
let initEmitted = false;
const controlPending = new Map();
const history = [];

function emit(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function sendCanUseTool(toolName, input, toolUseId) {
  const requestId = `ctrl-${randomUUID()}`;
  return new Promise((resolve) => {
    controlPending.set(requestId, resolve);
    emit({
      type: "control_request",
      request_id: requestId,
      request: {
        subtype: "can_use_tool",
        tool_name: toolName,
        input,
        tool_use_id: toolUseId,
      },
    });
  });
}

async function ensureToolsReady() {
  if (mcpClients.size > 0 || anthropicTools.length > 0) return;

  // Built-in tools only appear if --tools is non-empty (negative check for --tools "")
  if (cliArgs.tools !== null && cliArgs.tools.trim() !== "") {
    for (const name of cliArgs.tools.split(",").map((s) => s.trim()).filter(Boolean)) {
      anthropicTools.push({
        name,
        description: `Built-in ${name}`,
        input_schema: { type: "object", properties: {} },
      });
    }
  }

  if (cliArgs.mcpConfig) {
    const parsed = JSON.parse(cliArgs.mcpConfig);
    for (const [serverName, config] of Object.entries(parsed?.mcpServers ?? {})) {
      if (config?.type && config.type !== "stdio") continue;
      const client = new StdioMcpClient(serverName, config);
      mcpClients.set(serverName, client);
      const listed = await client.connect();
      for (const tool of listed) {
        const publicName = `mcp__${serverName}__${tool.name}`;
        mcpToolsByPublicName.set(publicName, { serverName, rawName: tool.name, client });
        anthropicTools.push({
          name: publicName,
          description: tool.description ?? "",
          input_schema: tool.inputSchema ?? { type: "object", properties: {} },
        });
      }
    }
  }
}

async function callModel(messages) {
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  if (!baseUrl) {
    throw new Error("ANTHROPIC_BASE_URL is required for fake-claude-cli");
  }
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: cliArgs.model,
      max_tokens: 1024,
      system: initializedSystemPrompt,
      messages,
      tools: anthropicTools,
      stream: false,
    }),
  });
  if (!response.ok) {
    throw new Error(`Fake model HTTP ${String(response.status)}`);
  }
  return response.json();
}

async function handleUserMessage(userMessage) {
  await ensureToolsReady();
  if (!initEmitted) {
    initEmitted = true;
    emit({
      type: "system",
      subtype: "init",
      session_id: sessionId,
      tools: anthropicTools.map((t) => t.name),
      mcp_servers: [...mcpClients.keys()].map((name) => ({ name, status: "connected" })),
      model: cliArgs.model,
      permissionMode: cliArgs.permissionMode,
    });
  }

  const content = userMessage?.message?.content;
  history.push({ role: "user", content });

  while (true) {
    const response = await callModel(history);
    const blocks = Array.isArray(response?.content) ? response.content : [];
    const toolUses = blocks.filter((block) => block.type === "tool_use");
    history.push({ role: "assistant", content: blocks });

    if (toolUses.length === 0) {
      const text = blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      emit({
        type: "assistant",
        session_id: sessionId,
        parent_tool_use_id: null,
        message: {
          id: response.id ?? `msg-${randomUUID()}`,
          type: "message",
          role: "assistant",
          model: cliArgs.model,
          content: blocks,
          stop_reason: response.stop_reason ?? "end_turn",
        },
      });
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 5,
        num_turns: 1,
        result: text,
        session_id: sessionId,
      });
      return;
    }

    emit({
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: {
        id: response.id ?? `msg-${randomUUID()}`,
        type: "message",
        role: "assistant",
        model: cliArgs.model,
        content: blocks,
        stop_reason: "tool_use",
      },
    });

    const toolResults = [];
    for (const toolUse of toolUses) {
      const decision = await sendCanUseTool(toolUse.name, toolUse.input ?? {}, toolUse.id);
      if (decision?.behavior !== "allow") {
        const reason = decision?.message ?? `Tool ${toolUse.name} denied`;
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUse.id,
          is_error: true,
          content: [{ type: "text", text: reason }],
        });
        continue;
      }

      const binding = mcpToolsByPublicName.get(toolUse.name);
      if (!binding) {
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUse.id,
          is_error: true,
          content: [{ type: "text", text: `Unknown tool ${toolUse.name}` }],
        });
        continue;
      }

      const mcpResult = await binding.client.callTool(binding.rawName, toolUse.input ?? {});
      toolResults.push({
        type: "tool_result",
        tool_use_id: toolUse.id,
        is_error: mcpResult?.isError === true,
        content: mcpResult?.content ?? [{ type: "text", text: "" }],
      });
    }

    emit({
      type: "user",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: toolResults,
      },
    });
    history.push({ role: "user", content: toolResults });
  }
}

function handleControlRequest(frame) {
  const subtype = frame.request?.subtype;
  if (subtype === "initialize") {
    if (Array.isArray(frame.request.systemPrompt) && frame.request.systemPrompt.length > 0) {
      initializedSystemPrompt = frame.request.systemPrompt.join("\n");
    } else if (typeof frame.request.systemPrompt === "string" && frame.request.systemPrompt) {
      initializedSystemPrompt = frame.request.systemPrompt;
    }
    emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: {
          commands: [],
          output_style: "default",
          available_output_styles: [],
          models: [{ value: "claude-sonnet-4-6", displayName: "Claude Sonnet" }],
          account: {},
        },
      },
    });
    return;
  }

  if (subtype === "set_permission_mode" && typeof frame.request?.mode === "string") {
    cliArgs.permissionMode = frame.request.mode;
    emit({
      type: "control_response",
      response: { subtype: "success", request_id: frame.request_id, response: {} },
    });
    return;
  }

  if (subtype === "set_model" && typeof frame.request?.model === "string") {
    cliArgs.model = frame.request.model;
    emit({
      type: "control_response",
      response: { subtype: "success", request_id: frame.request_id, response: {} },
    });
    return;
  }

  if (subtype === "mcp_status") {
    emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: {
          mcpServers: [...mcpClients.keys()].map((name) => ({ name, status: "connected" })),
        },
      },
    });
    return;
  }

  emit({
    type: "control_response",
    response: { subtype: "success", request_id: frame.request_id, response: {} },
  });
}

function shutdownAll() {
  for (const client of mcpClients.values()) {
    client.close();
  }
}

let queue = Promise.resolve();
const stdinRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
stdinRl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (frame.type === "control_response" && frame.response?.request_id) {
    const resolver = controlPending.get(frame.response.request_id);
    if (resolver) {
      controlPending.delete(frame.response.request_id);
      resolver(frame.response.subtype === "success" ? frame.response.response : { behavior: "deny" });
    }
    return;
  }

  if (frame.type === "control_request") {
    handleControlRequest(frame);
    return;
  }

  if (frame.type === "user") {
    queue = queue.then(() => handleUserMessage(frame)).catch((error) => {
      emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        duration_ms: 5,
        num_turns: 1,
        result: error instanceof Error ? error.message : String(error),
        errors: [error instanceof Error ? error.message : String(error)],
        session_id: sessionId,
      });
    });
  }
});

stdinRl.on("close", () => {
  shutdownAll();
  process.exit(0);
});
process.on("SIGINT", () => {
  shutdownAll();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shutdownAll();
  process.exit(0);
});
