import { request as httpRequest } from "node:http";
import { readdir, rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";

if (process.env.XINGMANG_UNREGISTERED_PARENT_SECRET) {
  throw new Error("UNREGISTERED_PARENT_ENV_LEAKED_TO_MCP_SERVER");
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const PROTOCOL_VERSION = "2025-11-25";

function respond(id: string | number | null, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function respondError(id: string | number | null, code: number, message: string): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

function resolveInsideWorkspace(workspaceDir: string, relativePath: string): string {
  if (typeof relativePath !== "string" || relativePath.trim() === "" || relativePath.includes("\0")) {
    throw new Error("Invalid relativePath");
  }
  const root = resolve(workspaceDir);
  const candidate = resolve(root, relativePath);
  const normalizedRoot = root.toLowerCase();
  const normalizedCandidate = candidate.toLowerCase();
  const prefix = normalizedRoot.endsWith("\\") || normalizedRoot.endsWith("/")
    ? normalizedRoot
    : `${normalizedRoot}${process.platform === "win32" ? "\\" : "/"}`;
  if (normalizedCandidate === normalizedRoot || !normalizedCandidate.startsWith(prefix)) {
    throw new Error("Path escapes workspace boundary");
  }
  if (basename(candidate) === "." || basename(candidate) === "..") {
    throw new Error("Invalid path target");
  }
  return candidate;
}

async function requestXingmangApproval(
  toolName: string,
  args: Record<string, unknown>,
  summary: string,
): Promise<{ decision: "allow" | "deny"; reason?: string }> {
  const bridgeUrl = process.env.XINGMANG_APPROVAL_BRIDGE_URL;
  const bridgeToken = process.env.XINGMANG_APPROVAL_BRIDGE_TOKEN;
  const sessionId = process.env.XINGMANG_SESSION_ID;
  if (!bridgeUrl || !bridgeToken || !sessionId) {
    return { decision: "deny", reason: "Approval bridge environment is missing" };
  }
  const payload = JSON.stringify({
    sessionId,
    toolName,
    server: "xingmang",
    arguments: args,
    summary,
  });
  const url = new URL(bridgeUrl);
  const { status, text } = await new Promise<{ status: number; text: string }>((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          authorization: `Bearer ${bridgeToken}`,
        },
        timeout: 0,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.setTimeout(0);
    req.on("error", rejectReq);
    req.end(payload);
  });
  if (status < 200 || status >= 300) {
    return { decision: "deny", reason: `Bridge HTTP ${String(status)}` };
  }
  const body = JSON.parse(text) as { decision?: unknown; reason?: unknown };
  if (body.decision === "allow") {
    return { decision: "allow" };
  }
  return {
    decision: "deny",
    reason: typeof body.reason === "string" ? body.reason : "Denied by Xingmang approval",
  };
}

async function handleRequest(msg: JsonRpcRequest): Promise<void> {
  const id = msg.id ?? null;

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return;
  }

  switch (msg.method) {
    case "initialize": {
      const requestedVersion =
        typeof msg.params?.protocolVersion === "string"
          ? msg.params.protocolVersion
          : PROTOCOL_VERSION;
      respond(id, {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fake-xingmang-mcp", version: "1.0.0" },
      });
      return;
    }
    case "ping": {
      respond(id, {});
      return;
    }
    case "tools/list": {
      respond(id, {
        tools: [
          {
            name: "xingmang_list_files",
            description: "List filenames inside the active workspace directory.",
            inputSchema: {
              type: "object",
              properties: {
                subdir: { type: "string" },
              },
              additionalProperties: false,
            },
          },
          {
            name: "xingmang_delete_file",
            description: "Delete a relative path inside the active workspace after Xingmang approval.",
            inputSchema: {
              type: "object",
              properties: {
                relativePath: { type: "string" },
              },
              required: ["relativePath"],
              additionalProperties: false,
            },
          },
        ],
      });
      return;
    }
    case "tools/call": {
      const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const args =
        typeof msg.params?.arguments === "object" && msg.params.arguments !== null
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      const workspaceDir = process.env.XINGMANG_WORKSPACE_DIR ?? process.cwd();

      if (toolName === "xingmang_list_files") {
        const subdir = typeof args.subdir === "string" && args.subdir.trim() ? args.subdir : ".";
        const target =
          subdir === "." ? resolve(workspaceDir) : resolveInsideWorkspace(workspaceDir, subdir);
        const entries = (await readdir(target)).sort();
        respond(id, {
          content: [{ type: "text", text: JSON.stringify(entries) }],
        });
        return;
      }

      if (toolName === "xingmang_delete_file") {
        const rel = typeof args.relativePath === "string" ? args.relativePath : "";
        const target = resolveInsideWorkspace(workspaceDir, rel);
        const approval = await requestXingmangApproval(
          "mcp__xingmang__xingmang_delete_file",
          args,
          `Delete ${rel}`,
        );
        if (approval.decision !== "allow") {
          respond(id, {
            isError: true,
            content: [
              {
                type: "text",
                text: `DENIED_BY_XINGMANG_APPROVAL: ${approval.reason ?? "User denied deletion"}`,
              },
            ],
          });
          return;
        }
        await rm(target, { recursive: true, force: false });
        respond(id, {
          content: [{ type: "text", text: `DELETED:${rel}` }],
        });
        return;
      }

      respondError(id, -32601, `Unknown MCP tool: ${toolName}`);
      return;
    }
    default: {
      if (msg.id !== undefined) {
        respondError(id, -32601, `Method not found: ${msg.method}`);
      }
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: JsonRpcRequest;
  try {
    parsed = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    return;
  }
  void handleRequest(parsed).catch((error) => {
    if (parsed.id !== undefined) {
      respondError(parsed.id ?? null, -32603, error instanceof Error ? error.message : String(error));
    }
  });
});
