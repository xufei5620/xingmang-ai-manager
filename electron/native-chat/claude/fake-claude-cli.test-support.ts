import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

export interface FakeAnthropicRelayRecord {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  bodyText: string
}

export interface FakeAnthropicRelayServer {
  readonly baseUrl: string
  readonly records: FakeAnthropicRelayRecord[]
  setHandler(
    handler:
      | ((req: http.IncomingMessage, res: http.ServerResponse, bodyText: string) => void | Promise<void>)
      | null,
  ): void
  close(): Promise<void>
}

export async function startFakeAnthropicRelay(): Promise<FakeAnthropicRelayServer> {
  const records: FakeAnthropicRelayRecord[] = []
  let customHandler:
    | ((req: http.IncomingMessage, res: http.ServerResponse, bodyText: string) => void | Promise<void>)
    | null = null

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const bodyText = Buffer.concat(chunks).toString('utf8')
    records.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      bodyText,
    })

    if (customHandler) {
      await customHandler(req, res, bodyText)
      return
    }

    if ((req.url ?? '').startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }))
      return
    }

    let parsedBody: Record<string, unknown> | null = null
    try {
      parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null
    } catch {
      parsedBody = null
    }
    if (parsedBody && parsedBody.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'msg_nonstream_1',
          type: 'message',
          role: 'assistant',
          model: typeof parsedBody.model === 'string' ? parsedBody.model : 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      )
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    })
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_relay_1',
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: 30,
            cache_read_input_tokens: 50,
            output_tokens: 1,
          },
        },
      })}\n\n`,
    )
    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 25 },
      })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind fake Anthropic relay')
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    records,
    setHandler(handler) {
      customHandler = handler
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
      })
    },
  }
}

export const FAKE_CLAUDE_CLI_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  const version = process.env.FAKE_CLAUDE_VERSION || '2.1.357 (Claude Code)';
  process.stdout.write(version + '\n');
  process.exit(0);
}

function getArgValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

const settingsPath = getArgValue('--settings');
let loadedSettings = null;
if (settingsPath) {
  try {
    loadedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch (err) {
    process.stderr.write('Failed reading settings: ' + String(err) + '\n');
  }
}

const traceFile = process.env.FAKE_CLAUDE_TRACE_FILE;
if (traceFile) {
  try {
    fs.appendFileSync(
      traceFile,
      JSON.stringify({
        args,
        envSnapshot: {
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
          ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
          ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
          CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
          CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK,
          CLAUDE_CODE_MAX_RETRIES: process.env.CLAUDE_CODE_MAX_RETRIES,
          DISABLE_TELEMETRY: process.env.DISABLE_TELEMETRY,
          DISABLE_ERROR_REPORTING: process.env.DISABLE_ERROR_REPORTING,
          CLAUDE_CODE_ENABLE_TELEMETRY: process.env.CLAUDE_CODE_ENABLE_TELEMETRY,
          NO_PROXY: process.env.NO_PROXY,
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
          IS_SANDBOX: process.env.IS_SANDBOX,
        },
        settingsLoaded: loadedSettings,
      }) + '\n',
    );
  } catch {}
}

let activePermissionMode = getArgValue('--permission-mode') || 'default';
let activeModel = getArgValue('--model') || 'claude-sonnet-4-6';
const scenario = process.env.FAKE_CLAUDE_SCENARIO || 'normal';
const sessionId = getArgValue('--resume') || getArgValue('--session-id') || 'sess_fake_1';
const configDir = process.env.CLAUDE_CONFIG_DIR || '';
if (configDir && !args.includes('--no-session-persistence')) {
  try {
    const projectsDir = path.join(configDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.writeFileSync(path.join(projectsDir, sessionId + '.jsonl'), '{"type":"session"}\n');
  } catch {}
}

function sendFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n');
}

const pendingControlResolvers = new Map();
let outSeq = 0;

function requestHostControl(requestPayload) {
  const reqId = 'cli_req_' + (++outSeq);
  return new Promise((resolve, reject) => {
    pendingControlResolvers.set(reqId, { resolve, reject });
    sendFrame({
      type: 'control_request',
      request_id: reqId,
      request: requestPayload,
    });
  });
}

async function callLoopbackMessages(promptText) {
  const baseUrl = loadedSettings && loadedSettings.env && loadedSettings.env.ANTHROPIC_BASE_URL;
  const authToken = loadedSettings && loadedSettings.env && loadedSettings.env.ANTHROPIC_AUTH_TOKEN;
  if (!baseUrl || !authToken) {
    throw new Error('Missing loopback settings in fake CLI');
  }
  const resp = await fetch(baseUrl + '/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'authorization': 'Bearer ' + authToken,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: activeModel,
      max_tokens: 128,
      stream: true,
      messages: [{ role: 'user', content: promptText }],
    }),
  });
  const text = await resp.text();
  return {
    status: resp.status,
    ok: resp.ok,
    retryHeader: resp.headers.get('x-should-retry'),
    text,
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }

  if (frame.type === 'control_response') {
    const resp = frame.response || {};
    const pending = pendingControlResolvers.get(resp.request_id);
    if (pending) {
      pendingControlResolvers.delete(resp.request_id);
      if (traceFile) {
        try {
          fs.appendFileSync(traceFile, JSON.stringify({ inboundControlResponse: resp }) + '\n');
        } catch {}
      }
      pending.resolve(resp);
    }
    return;
  }

  if (frame.type === 'control_request') {
    const reqId = frame.request_id;
    const req = frame.request || {};
    const subtype = req.subtype;

    if (subtype === 'initialize') {
      const initPermMode =
        scenario === 'init-mismatch-bypass'
          ? 'bypassPermissions'
          : scenario === 'init-dont-ask'
            ? 'dontAsk'
            : activePermissionMode;
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {
            current_permission_mode: initPermMode,
            supportsAutoMode: process.env.FAKE_CLAUDE_INIT_AUTO === '1',
          },
        },
      });
      return;
    }

    if (subtype === 'list_models') {
      const supportsAuto = process.env.FAKE_CLAUDE_SUPPORTS_AUTO === '1';
      if (process.env.FAKE_CLAUDE_DEFAULT_ONLY === '1') {
        sendFrame({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: reqId,
            response: {
              supported_models: [
                {
                  value: 'default',
                  resolvedModel: 'claude-opus-5-6',
                  displayName: 'Default (recommended)',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                  supportsAutoMode: supportsAuto,
                },
                {
                  value: 'fable',
                  resolvedModel: 'claude-fable-5-2',
                  displayName: 'Fable',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                  supportsAutoMode: supportsAuto,
                },
              ],
            },
          },
        });
        return;
      }
      if (process.env.FAKE_CLAUDE_ALIAS_MODELS === '1') {
        sendFrame({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: reqId,
            response: {
              supported_models: [
                {
                  value: 'default',
                  resolvedModel: 'claude-opus-5-6',
                  displayName: 'Default (recommended)',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                  supportsAutoMode: supportsAuto,
                },
                {
                  value: 'opus',
                  resolvedModel: 'claude-opus-5-6',
                  displayName: 'Opus',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                  supportsAutoMode: supportsAuto,
                },
                {
                  value: 'fable',
                  resolvedModel: 'claude-fable-5-2',
                  displayName: 'Fable',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                  supportsAutoMode: supportsAuto,
                },
                {
                  value: 'sonnet',
                  resolvedModel: 'claude-sonnet-5-6',
                  displayName: 'Sonnet',
                  supportsEffort: true,
                  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
                  supportsAutoMode: supportsAuto,
                },
              ],
            },
          },
        });
        return;
      }
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {
            models: [
              {
                value: 'claude-sonnet-4-6',
                displayName: 'Claude Sonnet 4.6',
                supportsEffort: true,
                supportedEffortLevels: ['low', 'medium', 'high'],
                supportsAutoMode: supportsAuto,
              },
              {
                value: 'claude-opus-4-6',
                displayName: 'Claude Opus 4.6',
                supportsEffort: true,
                supportedEffortLevels: ['medium', 'high', 'xhigh', 'max'],
                supportsAutoMode: supportsAuto,
              },
            ],
          },
        },
      });
      return;
    }

    if (subtype === 'get_settings') {
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {
            effective: {
              permissions: {
                defaultMode: activePermissionMode,
                ...(process.env.FAKE_CLAUDE_DISABLE_AUTO === '1' ? { disableAutoMode: true } : {}),
                ...(process.env.FAKE_CLAUDE_DISABLE_BYPASS === '1'
                  ? { disableBypassPermissionsMode: 'disable' }
                  : {}),
              },
            },
            applied: {
              model: activeModel,
              effort: 'medium',
            },
          },
        },
      });
      return;
    }

    if (subtype === 'get_context_usage') {
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {
            model: activeModel,
            maxTokens: 200000,
            rawMaxTokens: 200000,
            totalTokens: 150,
          },
        },
      });
      return;
    }

    if (subtype === 'set_permission_mode') {
      const overrideResult = process.env.FAKE_CLAUDE_PLAN_EXIT_SET_RESULT || '';
      if (overrideResult === 'error') {
        sendFrame({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: reqId,
            error: 'Cannot restore mode in headless session',
          },
        });
        return;
      }
      if (overrideResult === 'degrade-default') {
        activePermissionMode = 'default';
        sendFrame({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: reqId,
            response: { mode: 'default' },
          },
        });
        return;
      }
      activePermissionMode = req.mode || activePermissionMode;
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: { mode: activePermissionMode },
        },
      });
      if (overrideResult === 'emit-status') {
        sendFrame({
          type: 'system',
          subtype: 'status',
          permissionMode: activePermissionMode,
          session_id: sessionId,
        });
      }
      return;
    }

    if (subtype === 'set_model') {
      const requestedModel = typeof req.model === 'string' ? req.model.trim() : '';
      if (traceFile) {
        try {
          fs.appendFileSync(traceFile, JSON.stringify({ setModel: requestedModel }) + '\n');
        } catch {}
      }
      const shortAliases = {
        default: 'claude-opus-5-6',
        opus: 'claude-opus-5-6',
        fable: 'claude-fable-5-2',
        sonnet: 'claude-sonnet-5-6',
        haiku: 'claude-haiku-5-5',
      };
      const resolvedAlias = shortAliases[requestedModel.toLowerCase()];
      if (resolvedAlias) {
        activeModel = resolvedAlias;
        sendFrame({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: reqId,
            response: { model: activeModel },
          },
        });
        return;
      }
      try {
        const baseUrl = loadedSettings && loadedSettings.env && loadedSettings.env.ANTHROPIC_BASE_URL;
        const authToken = loadedSettings && loadedSettings.env && loadedSettings.env.ANTHROPIC_AUTH_TOKEN;
        if (!baseUrl || !authToken) {
          throw new Error('Missing loopback settings in fake CLI');
        }
        const checkResp = await fetch(baseUrl + '/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': 'Bearer ' + authToken,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: requestedModel,
            max_tokens: 1,
            stream: false,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
        await checkResp.text().catch(() => '');
        if (!checkResp.ok) {
          sendFrame({
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: reqId,
              error: 'model not changed (HTTP ' + String(checkResp.status) + ')',
            },
          });
          return;
        }
        activeModel = requestedModel;
        sendFrame({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: reqId,
            response: { model: activeModel },
          },
        });
      } catch (err) {
        sendFrame({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: reqId,
            error: 'model not changed: ' + (err instanceof Error ? err.message : String(err)),
          },
        });
      }
      return;
    }

    if (subtype === 'apply_flag_settings') {
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: { ok: true },
        },
      });
      return;
    }

    if (subtype === 'stop_task') {
      if (traceFile) {
        try {
          fs.appendFileSync(traceFile, JSON.stringify({ stopTaskId: req.task_id }) + '\n');
        } catch {}
      }
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {},
        },
      });
      return;
    }

    if (subtype === 'interrupt') {
      sendFrame({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {},
        },
      });
      if (scenario === 'interrupt-settle' || scenario === 'buffered-stream-tail') {
        sendFrame({
          type: 'result',
          subtype: 'interrupted',
          is_error: false,
          stop_reason: 'interrupted',
          result: '',
          session_id: sessionId,
        });
      }
      return;
    }
  }

  if (frame.type === 'user' && scenario === 'post-turn-bg-ping') {
    sendFrame({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: activeModel,
      permissionMode: activePermissionMode,
    });
    sendFrame({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-task-1',
      session_id: sessionId,
    });
    await callLoopbackMessages('active-turn-ping');
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg_bg_1',
        role: 'assistant',
        content: [{ type: 'text', text: 'Done main turn' }],
      },
    });
    sendFrame({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      result: 'Done main turn',
      session_id: sessionId,
    });
    setTimeout(async () => {
      try {
        const res = await callLoopbackMessages('leaked-post-turn-ping');
        if (traceFile) {
          fs.appendFileSync(
            traceFile,
            JSON.stringify({
              postTurnHttpStatus: res.status,
              postTurnRetryHeader: res.retryHeader,
              postTurnBody: res.text,
            }) + '\n',
          );
        }
      } catch (err) {
        if (traceFile) {
          fs.appendFileSync(traceFile, JSON.stringify({ postTurnHttpError: String(err) }) + '\n');
        }
      }
    }, 60);
    return;
  }

  if (frame.type === 'user' && scenario === 'thinking-and-two-text-blocks') {
    sendFrame({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: activeModel,
      permissionMode: activePermissionMode,
    });
    await callLoopbackMessages('multi-block');
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'message_start', message: { id: 'msg_multi_1', usage: { input_tokens: 10, output_tokens: 1 } } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Think ' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step.' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_stop', index: 0 },
    });
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg_multi_1', role: 'assistant', content: [{ type: 'thinking', thinking: 'Think step.' }] },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Alpha ' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'one.' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_stop', index: 1 },
    });
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg_multi_1', role: 'assistant', content: [{ type: 'text', text: 'Alpha one.' }] },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Beta two.' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_stop', index: 2 },
    });
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg_multi_1', role: 'assistant', content: [{ type: 'text', text: 'Beta two.' }] },
    });
    sendFrame({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      result: 'Alpha one.Beta two.',
      session_id: sessionId,
    });
    return;
  }

  if (frame.type === 'user' && scenario === 'text-tool-text-same-message') {
    sendFrame({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: activeModel,
      permissionMode: activePermissionMode,
    });
    await callLoopbackMessages('tool-interleaved');
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Before tool. ' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_stop', index: 0 },
    });
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg_tt_1', role: 'assistant', content: [{ type: 'text', text: 'Before tool. ' }] },
    });
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'msg_tt_1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_mid_1', name: 'Read', input: { file_path: 'README.md' } }],
      },
    });
    sendFrame({
      type: 'user',
      session_id: sessionId,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_mid_1', content: 'ok', is_error: false }] },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'After tool.' } },
    });
    sendFrame({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_stop', index: 2 },
    });
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg_tt_1', role: 'assistant', content: [{ type: 'text', text: 'After tool.' }] },
    });
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg_tt_2', role: 'assistant', content: [{ type: 'text', text: ' Direct block.' }] },
    });
    sendFrame({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      result: 'Before tool. After tool. Direct block.',
      session_id: sessionId,
    });
    return;
  }

  if (frame.type === 'user' && scenario === 'plan-exit-real-default') {
    const turnIdx = ++outSeq;
    sendFrame({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: activeModel,
      permissionMode: activePermissionMode,
    });
    await callLoopbackMessages('plan-turn-' + turnIdx);
    if (activePermissionMode === 'plan') {
      const resp = await requestHostControl({
        subtype: 'can_use_tool',
        tool_name: 'ExitPlanMode',
        tool_use_id: 'tu_exit_real_1',
        input: { plan: 'Approve real plan exit' },
      });
      if (resp.subtype === 'success' && resp.response && resp.response.behavior === 'allow') {
        activePermissionMode = 'default';
        sendFrame({
          type: 'system',
          subtype: 'status',
          permissionMode: 'default',
          session_id: sessionId,
        });
        await new Promise((r) => setTimeout(r, 80));
        sendFrame({
          type: 'assistant',
          session_id: sessionId,
          message: { id: 'msg_plan_exit_done', role: 'assistant', content: [{ type: 'text', text: 'Executed in mode ' + activePermissionMode }] },
        });
        sendFrame({
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: 'end_turn',
          result: 'Executed in mode ' + activePermissionMode,
          session_id: sessionId,
        });
        return;
      }
    }
    sendFrame({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg_plan_turn_' + turnIdx, role: 'assistant', content: [{ type: 'text', text: 'Turn mode ' + activePermissionMode }] },
    });
    sendFrame({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      result: 'Turn mode ' + activePermissionMode,
      session_id: sessionId,
    });
    return;
  }

  if (frame.type === 'user' && scenario === 'init-model-mismatch') {
    sendFrame({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: 'claude-haiku-unexpected-999',
      permissionMode: activePermissionMode,
    });
    return;
  }

  if (frame.type === 'user') {
    const text =
      (frame.message && Array.isArray(frame.message.content) && frame.message.content[0] && frame.message.content[0].text) || '';

    const reportedPerm =
      scenario === 'turn-mismatch-bypass'
        ? 'bypassPermissions'
        : scenario === 'turn-dont-ask'
          ? 'dontAsk'
          : scenario === 'turn-null-permission'
            ? null
            : scenario === 'turn-plan-silent-default'
              ? 'default'
              : activePermissionMode;

    sendFrame({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: activeModel,
      permissionMode: reportedPerm,
    });

    if (scenario === 'turn-mismatch-bypass' || scenario === 'turn-dont-ask' || scenario === 'turn-null-permission' || scenario === 'turn-plan-silent-default') {
      return;
    }

    if (scenario === 'echo-content-blocks') {
      const blocks = Array.isArray(frame.message && frame.message.content) ? frame.message.content : [];
      const summary = blocks.map((b) => b.type + ':' + (b.source ? b.source.media_type : b.text)).join('|');
      sendFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: summary,
        session_id: sessionId,
      });
      return;
    }

    if (scenario === 'plan-exit-and-reenter') {
      if (text.includes('exit-plan')) {
        const epResp = await requestHostControl({
          subtype: 'can_use_tool',
          tool_name: 'ExitPlanMode',
          tool_use_id: 'tool_exit_approved_1',
          input: { plan: 'Approved plan' },
        });
        if (epResp.response && epResp.response.behavior === 'allow') {
          activePermissionMode = 'default';
          sendFrame({
            type: 'system',
            subtype: 'status',
            status: null,
            permissionMode: 'default',
            session_id: sessionId,
          });
        }
        sendFrame({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'exited:' + activePermissionMode,
          session_id: sessionId,
        });
        return;
      }
      sendFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'turn-mode:' + activePermissionMode,
        session_id: sessionId,
      });
      return;
    }

    if (scenario === 'hang-turn-until-kill') {
      await callLoopbackMessages(text).catch(() => undefined);
      return;
    }

    if (scenario === 'hang-forever') {
      return;
    }

    if (scenario === 'stream-delta-usage-no-http') {
      sendFrame({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg_delta_usage',
            usage: {
              input_tokens: 210,
              cache_creation_input_tokens: 45,
              cache_read_input_tokens: 80,
              output_tokens: 1,
            },
          },
        },
      });
      sendFrame({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Delta usage ok' },
        },
      });
      sendFrame({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 19 },
        },
      });
      sendFrame({
        type: 'result',
        parent_tool_use_id: null,
        subtype: 'success',
        is_error: false,
        stop_reason: 'end_turn',
        result: 'Delta usage ok',
        session_id: sessionId,
      });
      return;
    }

    if (scenario === 'approval-flow') {
      const approvalResp = await requestHostControl({
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'tool_bash_1',
        input: { command: 'echo hello' },
        description: 'Run shell command echo hello',
        permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits' }],
      });
      const respObj = approvalResp.response || {};
      if (respObj.behavior !== 'allow') {
        sendFrame({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Tool denied: ' + (respObj.message || ''),
          session_id: sessionId,
        });
        return;
      }
      sendFrame({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: activeModel,
          content: [{ type: 'text', text: 'Ran command safely' }],
        },
      });
      sendFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Ran command safely',
        session_id: sessionId,
      });
      return;
    }

    if (scenario === 'ask-user-question-cancel') {
      sendFrame({
        type: 'control_request',
        request_id: 'cli_ask_cancel_1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          tool_use_id: 'tool_ask_1',
          input: { questions: [{ question: 'Pick target?', options: [{ label: 'A' }, { label: 'B' }] }] },
        },
      });
      setTimeout(() => {
        sendFrame({
          type: 'control_cancel_request',
          request_id: 'cli_ask_cancel_1',
        });
        sendFrame({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Cancelled ask',
          session_id: sessionId,
        });
      }, 40);
      return;
    }

    if (scenario === 'ask-and-exit-plan') {
      const askResp = await requestHostControl({
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tool_ask_2',
        input: { questions: [{ question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] },
      });
      const planResp = await requestHostControl({
        subtype: 'can_use_tool',
        tool_name: 'ExitPlanMode',
        tool_use_id: 'tool_exit_plan_1',
        input: { plan: 'Step 1: edit\nStep 2: test' },
      });
      const askOk = askResp.response && askResp.response.behavior === 'allow';
      const planOk = planResp.response && planResp.response.behavior === 'allow';
      sendFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'ask=' + String(askOk) + ',plan=' + String(planOk),
        session_id: sessionId,
      });
      return;
    }

    if (scenario === 'buffered-stream-tail') {
      await callLoopbackMessages(text);
      const secret = process.env.FAKE_CLAUDE_STREAM_SECRET;
      const emitDelta = (index, delta) => sendFrame({
        type: 'stream_event',
        event: { type: 'content_block_delta', index, delta },
      });
      emitDelta(0, { type: 'thinking_delta', thinking: '思考 ' + secret.slice(0, 5) });
      emitDelta(0, { type: 'thinking_delta', thinking: secret.slice(5) + ' 尾字y' });
      emitDelta(1, { type: 'text_delta', text: '回答 ' + secret.slice(0, 5) });
      emitDelta(1, { type: 'text_delta', text: secret.slice(5) + ' 末字y' });
      if (text === 'stop') return;
      sendFrame({
        type: 'result',
        subtype: text === 'fail' ? 'error_during_execution' : 'success',
        is_error: text === 'fail',
        result: text === 'fail' ? 'failed ' + secret : '回答 ' + secret + ' 末字y',
        session_id: sessionId,
      });
      return;
    }

    if (scenario === 'subagent-and-synthetic') {
      sendFrame({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_syn_quiet',
          role: 'assistant',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'No response requested.' }],
        },
      });
      sendFrame({
        type: 'stream_event',
        parent_tool_use_id: 'tool_agent_1',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'SUBAGENT_SECRET_THOUGHT' } },
      });
      sendFrame({
        type: 'result',
        parent_tool_use_id: 'tool_agent_1',
        subtype: 'success',
        is_error: false,
        result: 'SUBAGENT_RESULT',
      });
      sendFrame({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'message_start', message: { id: 'msg_root_1' } },
      });
      sendFrame({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Main root reply' } },
      });
      sendFrame({
        type: 'result',
        parent_tool_use_id: null,
        subtype: 'success',
        is_error: false,
        result: 'Main root reply',
        session_id: sessionId,
      });
      return;
    }

    if (scenario === 'synthetic-error-leak') {
      const secretVal = process.env.FAKE_CLAUDE_LEAK_SECRET || 'sk-ant-real-secret-999999';
      sendFrame({
        type: 'assistant',
        parent_tool_use_id: null,
        isApiErrorMessage: true,
        message: {
          id: 'msg_syn_err',
          role: 'assistant',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'API Error: unauthorized with ' + secretVal }],
        },
      });
      sendFrame({
        type: 'result',
        parent_tool_use_id: null,
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['Failed with bearer ' + secretVal],
        session_id: sessionId,
      });
      return;
    }

    const relayRes = await callLoopbackMessages(text);
    if (!relayRes.ok) {
      sendFrame({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['Relay HTTP ' + relayRes.status],
        session_id: sessionId,
      });
      return;
    }

    const leakSecret = process.env.FAKE_CLAUDE_STREAM_SECRET || '';
    const partA = leakSecret ? 'Hello ' + leakSecret.slice(0, 6) : 'Hello ';
    const partB = leakSecret ? leakSecret.slice(6) + ' world' : 'from Claude';

    sendFrame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { id: 'msg_stream_1' } },
    });
    sendFrame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Thinking step...' } },
    });
    sendFrame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_read_1', name: 'Read', input: { file_path: 'README.md' } } },
    });
    sendFrame({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_read_1', content: 'README content', is_error: false }],
      },
    });
    sendFrame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { id: 'msg_stream_2' } },
    });
    sendFrame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: partA } },
    });
    sendFrame({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: partB } },
    });
    sendFrame({
      type: 'result',
      parent_tool_use_id: null,
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      result: partA + partB,
      session_id: sessionId,
      modelUsage: {
        [activeModel]: {
          contextWindow: 200000,
        },
      },
    });
  }
});

rl.on('close', () => {
  process.exit(0);
});
`

export function writeFakeClaudeCliScript(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  const scriptPath = path.join(dir, `fake-claude-cli-${randomUUID().slice(0, 8)}.cjs`)
  fs.writeFileSync(scriptPath, FAKE_CLAUDE_CLI_SCRIPT, 'utf8')
  return scriptPath
}
