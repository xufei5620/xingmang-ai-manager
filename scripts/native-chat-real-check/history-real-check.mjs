// 用三家的真工具对着本机假模型聊几轮，关掉，再用 history 的只读读法读回来逐条比对。
// 只连本机，不登录、不碰原来的主目录，也不发真实的模型请求。
//
//   XINGMANG_REAL_CHECK_CODEX_BIN / XINGMANG_REAL_CLAUDE_BIN / XINGMANG_REAL_DSH_BIN 指向各家的可执行文件，
//   没给的那家跳过。DeepSeek Harness 要 Node 24.22.3 以上来跑这个脚本。
//   --only codex|claude|deepseek 只跑一家，--keep 留下临时目录好看原始记录。
//
// 聊天放在子进程里，最后一轮说到一半把它强杀，跟星芒崩溃、断电之后重新打开是一个样子；读是在另一个进程里读。
import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { createNativeChatGuard } = require('../../dist-electron/native-chat/guard.js')

const args = process.argv.slice(2)
const onlyIndex = args.indexOf('--only')
const only = onlyIndex >= 0 ? args[onlyIndex + 1] : null
const keep = args.includes('--keep')
const repoRoot = fs.realpathSync.native(process.cwd())
const talking = process.env.XINGMANG_HISTORY_CHECK_TALK ? JSON.parse(process.env.XINGMANG_HISTORY_CHECK_TALK) : null
const tempRoot = talking?.tempRoot ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-history-check-')))

function makeDirectory(...segments) {
  const directory = path.join(tempRoot, ...segments)
  fs.mkdirSync(directory, { recursive: true })
  return directory
}

// ---------------------------------------------------------------- 假模型

let script = []
let requestCount = 0

function sse(res, name, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`${name ? `event: ${name}\n` : ''}data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`)
}

function writeResponses(res, step, seq) {
  sse(res, 'response.created', { type: 'response.created', response: { id: `resp_${seq}`, status: 'in_progress' } })
  const output = []
  if (step.reasoning) {
    const item = { id: `rs_${seq}`, type: 'reasoning', summary: [{ type: 'summary_text', text: step.reasoning }] }
    sse(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, summary: [] } })
    sse(res, 'response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', item_id: item.id, output_index: 0, summary_index: 0, delta: step.reasoning })
    sse(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item })
    output.push(item)
  }
  if (step.text) {
    const item = { id: `msg_${seq}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.text }] }
    const index = output.length
    sse(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress', content: [] } })
    sse(res, 'response.output_text.delta', { type: 'response.output_text.delta', item_id: item.id, output_index: index, content_index: 0, delta: step.text })
    if (step.hang) return
    sse(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: index, item })
    output.push(item)
  }
  if (step.tool) {
    const item = step.tool.freeform === undefined
      ? { id: `fc_${seq}`, type: 'function_call', call_id: `call_${seq}`, name: step.tool.name, arguments: JSON.stringify(step.tool.args) }
      : { id: `ct_${seq}`, type: 'custom_tool_call', call_id: `call_${seq}`, name: step.tool.name, input: step.tool.freeform }
    sse(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: output.length, item })
    output.push(item)
  }
  sse(res, 'response.completed', { type: 'response.completed', response: { id: `resp_${seq}`, status: 'completed', output, usage: { input_tokens: 30, output_tokens: 9, total_tokens: 39 } } })
  res.end()
}

function writeMessages(res, step, seq, model) {
  sse(res, 'message_start', { type: 'message_start', message: { id: `msg_${seq}`, type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } })
  let index = 0
  if (step.reasoning) {
    sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } })
    sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: step.reasoning } })
    sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'ZmFrZQ==' } })
    sse(res, 'content_block_stop', { type: 'content_block_stop', index })
    index += 1
  }
  if (step.text) {
    sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
    sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: step.text } })
    if (step.hang) return
    sse(res, 'content_block_stop', { type: 'content_block_stop', index })
    index += 1
  }
  if (step.tool) {
    sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${seq}`, name: step.tool.name, input: {} } })
    sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.tool.args) } })
    sse(res, 'content_block_stop', { type: 'content_block_stop', index })
  }
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } })
  sse(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

function writeCompletions(res, step, seq, model) {
  const chunk = (delta, finish = null, usage) => sse(res, '', {
    id: `chatcmpl-${seq}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}),
  })
  chunk({ role: 'assistant', content: '' })
  if (step.reasoning) chunk({ reasoning_content: step.reasoning })
  if (step.text) chunk({ content: step.text })
  if (step.hang) return
  if (step.tool) {
    chunk({ tool_calls: [{ index: 0, id: `call_${seq}`, type: 'function', function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] })
  }
  chunk({}, step.tool ? 'tool_calls' : 'stop', { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 })
  sse(res, '', '[DONE]')
  res.end()
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    requestCount += 1
    const seq = requestCount
    let body = {}
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* 空请求体 */ }
    const step = script.shift() ?? { text: '没有安排的回答' }
    if (step.status) {
      res.writeHead(step.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'server_error', message: '假模型故意失败' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const url = req.url.split('?')[0]
    if (url.endsWith('/responses')) writeResponses(res, step, seq)
    else if (url.endsWith('/messages')) writeMessages(res, step, seq, body.model)
    else writeCompletions(res, step, seq, body.model)
  })
})

// ---------------------------------------------------------------- 三家各自怎么起

function forkCodexhostWorker(modulePath, argv = [], options = {}) {
  const emitter = new EventEmitter()
  const child = spawn(process.execPath, [modulePath, ...argv], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false })
  let shutdownId = null
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  child.once('spawn', () => queueMicrotask(() => emitter.emit('message', { type: 'ready', pid: child.pid })))
  lines.on('line', (line) => {
    try { emitter.emit('message', JSON.parse(line)) } catch { /* 诊断输出 */ }
  })
  child.stderr.on('data', () => undefined)
  child.on('exit', (code) => {
    if (shutdownId !== null) emitter.emit('message', { type: 'shutdown-ack', id: shutdownId, pid: child.pid })
    lines.close()
    emitter.emit('exit', code ?? 0)
  })
  return {
    get pid() { return child.pid },
    stdout: null,
    stderr: child.stderr,
    postMessage(message) {
      if (message?.type === 'shutdown') {
        shutdownId = message.id ?? ''
        child.stdin.end()
        return
      }
      if (!child.stdin.writableEnded) child.stdin.write(`${JSON.stringify(message)}\n`)
    },
    kill() { return child.kill('SIGKILL') },
    on(event, listener) { emitter.on(event, listener); return this },
    off(event, listener) { emitter.off(event, listener); return this },
    removeListener(event, listener) { emitter.removeListener(event, listener); return this },
  }
}

const resolveAttachment = async () => ({ kind: 'text', text: '附件里的字', mimeType: 'text/plain' })

const providers = {
  codex(origin, dirs) {
    const bin = process.env.XINGMANG_REAL_CHECK_CODEX_BIN?.trim()
    if (!bin) return null
    const { createCodexNativeChatAdapter } = require('../../dist-electron/native-chat/codex/index.js')
    const env = { ...process.env, HOME: dirs.home, USERPROFILE: dirs.home, CODEX_HOME: path.join(dirs.home, '.codex') }
    fs.mkdirSync(env.CODEX_HOME, { recursive: true })
    const resolveCommand = async () => ({ executable: bin, argv: [] })
    return {
      adapter: () => createCodexNativeChatAdapter({
        env, userHome: dirs.home, isPackaged: true, allowLoopbackUpstream: true, resolveCommand, resolveAttachment,
        resolveUpstream: async () => ({ baseUrl: `${origin}/v1`, apiKey: 'sk-history-check-0001', allowLoopbackUpstream: true }),
      }),
      historyOptions: { codex: { env, userHome: dirs.home, isPackaged: true, resolveCommand } },
      command: (command) => ({ name: 'exec_command', args: { cmd: command } }),
      writeFile: (name, content) => ({ name: 'apply_patch', freeform: `*** Begin Patch\n*** Add File: ${name}\n+${content}\n*** End Patch\n` }),
    }
  },
  claude(origin, dirs) {
    const bin = (process.env.XINGMANG_REAL_CLAUDE_BIN ?? process.env.XINGMANG_REAL_CHECK_CLAUDE_BIN)?.trim()
    if (!bin) return null
    const { createClaudeNativeChatAdapter } = require('../../dist-electron/native-chat/claude/index.js')
    const env = { ...process.env, HOME: dirs.home, USERPROFILE: dirs.home, CLAUDE_CONFIG_DIR: path.join(dirs.home, '.claude') }
    return {
      adapter: () => createClaudeNativeChatAdapter({
        env, allowLoopbackUpstream: true, tempRootDir: dirs.temp, resolveAttachment,
        resolveCommand: async () => ({ executable: bin, argv: [] }),
        resolveCredentials: async () => ({ baseUrl: origin, apiKey: 'sk-ant-history-check-0001' }),
      }),
      historyOptions: { claude: { env, userHome: dirs.home } },
      command: (command) => ({ name: 'Bash', args: { command, description: '列出文件' } }),
      writeFile: (name, content) => ({ name: 'Write', args: { file_path: path.join(dirs.project, name), content } }),
    }
  },
  deepseek(origin, dirs) {
    const bin = (process.env.XINGMANG_REAL_DSH_BIN ?? process.env.XINGMANG_REAL_CHECK_DSH_BIN)?.trim()
    if (!bin) return null
    const { createCodexhostHost } = require('../../dist-electron/codexhost-host.js')
    const { createDeepSeekNativeChatAdapter } = require('../../dist-electron/native-chat/deepseek/index.js')
    const stateDir = makeDirectory('deepseek', 'state')
    const model = { id: 'deepseek-chat', displayName: 'deepseek-chat', supportsImages: true, reasoningEfforts: { low: 'low', high: 'high' }, defaultReasoningEffort: 'high' }
    return {
      adapter: () => {
        const host = createCodexhostHost({
          appRoot: repoRoot, stateDir,
          windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
          forkWorker: forkCodexhostWorker,
          resolveHarnessLaunch: async () => ({ nodeExecutable: process.execPath, entrypoint: fs.realpathSync(bin) }),
          log: () => undefined,
        })
        return createDeepSeekNativeChatAdapter({
          codexhostHost: host, attachmentTempRoot: dirs.temp, userHome: dirs.home, allowLoopbackUpstream: true, resolveAttachment,
          resolveRuntime: async () => ({ providerId: 'xingmang-gateway', defaultModelId: model.id, models: [model] }),
          resolveUpstream: async () => ({ baseUrl: `${origin}/v1`, apiKey: 'sk-history-check-0001', allowLoopbackUpstream: true }),
        })
      },
      historyOptions: { deepseek: { stateDir, userHome: dirs.home } },
      model: model.id,
      // 只读档里不声明要越过沙箱的命令直接被挡，不会来问
      refused: { name: 'bash', args: { command: 'rm -rf a.txt', description: '删掉文件', sandbox_permissions: 'workspace-write', justification: '客户要删' } },
      command: (command) => ({ name: 'bash', args: { command, description: '列出文件' } }),
      writeFile: (name, content) => ({ name: 'write', args: { file_path: name, content } }),
    }
  },
}

// ---------------------------------------------------------------- 聊几轮

async function waitFor(events, from, predicate, label, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = events.slice(from).find(predicate)
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  throw new Error(`等不到 ${label}：${JSON.stringify(events.slice(from)).slice(0, 1500)}`)
}

const settled = (event) => ['turn-completed', 'turn-failed', 'disconnected'].includes(event.type)

function setScript(steps) {
  return new Promise((resolve) => {
    process.once('message', resolve)
    process.send({ script: steps })
  })
}

/** 子进程里跑：聊七轮，最后一轮说到一半把自己强杀。 */
async function talk(setup, dirs) {
  const events = []
  const guard = createNativeChatGuard(setup.adapter(), { userHome: dirs.home })
  guard.subscribe((event) => events.push(event))
  const options = await guard.readOptions({ projectFolder: dirs.project })
  assert.equal(options.ok, true, JSON.stringify(options))
  const model = setup.model ?? options.data.defaultModelId ?? options.data.models[0].id
  const opened = await guard.openOrResumeSession({ projectFolder: dirs.project, modelId: model, permissionMode: 'ask' })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const nativeSessionId = opened.data.nativeSessionId

  let sequence = 0
  async function turn(text, steps, extra = {}) {
    sequence += 1
    const from = events.length
    await setScript(steps)
    const sent = await guard.sendMessage({
      requestId: `history-${sequence}`, nativeSessionId, text, permissionMode: extra.mode ?? 'ask',
      ...(extra.attachments ? { attachments: extra.attachments } : {}),
    })
    assert.equal(sent.ok, true, JSON.stringify(sent))
    if (extra.approval) {
      const asked = await waitFor(events, from, (event) => event.type === 'approval-requested' || settled(event), '批准')
      assert.equal(asked.type, 'approval-requested', `没有来问：${JSON.stringify(events.slice(from))}`)
      await guard.respondApproval({ nativeSessionId, approvalId: asked.approvalId, decision: extra.approval })
    }
    if (extra.stop || extra.kill) {
      await waitFor(events, from, (event) => event.type === 'text-delta', '第一段字')
      if (extra.stop) await guard.stopTurn({ nativeSessionId, timeoutMs: 10_000 })
      return
    }
    const end = await waitFor(events, from, settled, '这一轮结束')
    if (!extra.fails) assert.equal(end.type, 'turn-completed', JSON.stringify(end))
  }

  await turn('你好，先打个招呼', [{ reasoning: '客户在打招呼。', text: '你好！\n\n有什么可以帮你？' }], {
    attachments: [{ attachmentId: 'a1', name: '说明.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: 15 }],
  })
  await turn('看看有哪些文件', [{ text: '我先看一下。', tool: setup.command('echo HISTORY_OUTPUT') }, { text: '看完了，只有一行。' }], { mode: 'full-access' })
  await turn('写一个 a.txt', [{ tool: setup.writeFile('a.txt', 'HISTORY_FILE') }, { text: '写好了。' }], { mode: 'full-access' })
  await turn('再删掉它', [{ tool: setup.refused ?? setup.command('rm -rf a.txt') }, { text: '好，那就不删。' }], { approval: 'deny' })
  await turn('这一轮会失败', [{ status: 500 }], { fails: true })
  await turn('说长一点', [{ text: '说到一半', hang: true }], { stop: true })
  await turn('最后一轮说到一半就断了', [{ text: '断在这里', hang: true }], { kill: true })
  fs.writeFileSync(path.join(dirs.temp, 'talked.json'), JSON.stringify({ nativeSessionId, model, events }, null, 1))
  process.kill(process.pid, 'SIGKILL')
}

function talkInChild(name, origin) {
  return new Promise((resolve) => {
    const child = fork(fileURLToPath(import.meta.url), [], {
      env: { ...process.env, XINGMANG_HISTORY_CHECK_TALK: JSON.stringify({ name, origin, tempRoot }) },
    })
    child.on('message', (message) => {
      script = [...message.script]
      child.send('ready')
    })
    child.on('exit', resolve)
  })
}

// ---------------------------------------------------------------- 比对

function describe(message) {
  const { activity } = message
  return {
    role: message.role,
    ...(message.content ? { content: message.content } : {}),
    ...(message.status !== 'completed' ? { status: message.status } : {}),
    ...(message.stopReason ? { stopReason: message.stopReason } : {}),
    ...(message.failure ? { failure: message.failure.code } : {}),
    ...(message.attachments ? { attachments: message.attachments.map((item) => `${item.kind}:${item.name}`) } : {}),
    ...(message.role === 'tool' ? {
      step: [activity.kind, activity.status],
      ...(activity.command ? { command: activity.command } : {}),
      ...(activity.output && activity.kind === 'command' ? { output: activity.output.trim() } : {}),
      ...(activity.fileNames ? { files: activity.fileNames } : {}),
    } : {}),
    ...(message.fileChanges ? { changes: message.fileChanges.items.map((item) => `${item.kind}:${item.relativePath}:+${item.linesAdded}`) } : {}),
  }
}

function expected(name) {
  // DeepSeek 的记录里没有文件名。没说完的字 Codex 不落盘，读回来只有“停了”；其余两家留着已经说出来的那半句。
  const half = (content) => (name === 'codex' ? {} : { content })
  return [
    { role: 'user', content: '你好，先打个招呼', attachments: [name === 'deepseek' ? 'text:附件' : 'text:说明.txt'] },
    { role: 'reasoning', content: '客户在打招呼。' },
    { role: 'assistant', content: '你好！\n\n有什么可以帮你？' },
    { role: 'user', content: '看看有哪些文件' },
    { role: 'assistant', content: '我先看一下。' },
    { role: 'tool', step: ['command', 'completed'], command: 'echo HISTORY_OUTPUT', output: 'HISTORY_OUTPUT' },
    { role: 'assistant', content: '看完了，只有一行。' },
    { role: 'user', content: '写一个 a.txt' },
    { role: 'tool', step: ['edit-file', 'completed'], files: ['a.txt'] },
    { role: 'assistant', content: '写好了。', changes: ['added:a.txt:+1'] },
    { role: 'user', content: '再删掉它' },
    { role: 'tool', step: ['command', 'denied'], command: 'rm -rf a.txt' },
    { role: 'assistant', content: '好，那就不删。' },
    { role: 'user', content: '这一轮会失败' },
    { role: 'assistant', status: 'failed', failure: 'PROVIDER_RESPONSE_FAILED' },
    { role: 'user', content: '说长一点' },
    { role: 'assistant', ...half('说到一半'), status: 'stopped', ...(name === 'claude' ? { stopReason: 'user-stopped' } : {}) },
    { role: 'user', content: '最后一轮说到一半就断了' },
  ]
}

function compare(name, data, dirs) {
  const messages = data.messages.map(describe)
  const wanted = expected(name)
  assert.deepEqual(messages.slice(0, wanted.length), wanted)
  // 强杀时最后半句有没有落盘要看运气，但不许当成答完了，也不许整轮不见。
  const rest = data.messages.slice(wanted.length)
  assert.equal(rest.length, 1)
  assert.equal(rest[0].status, 'stopped')
  assert.ok(['', '断在这里'].includes(rest[0].content), rest[0].content)
  const serialized = JSON.stringify(data)
  for (const secret of [dirs.project, dirs.home, 'history-check-0001', '假模型故意失败']) {
    // 按 JSON 里的写法找：Windows 的反斜杠在里面是两个，直接找永远找不到。
    assert.ok(!serialized.includes(JSON.stringify(secret).slice(1, -1)), `读回来的内容里不该有 ${secret}`)
  }
}

function snapshot(directory) {
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:jsonl|zstd|json)$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => `${file} ${fs.statSync(file).size} ${fs.statSync(file).mtimeMs}`).sort()
}

async function check(name, origin) {
  const dirs = prepareDirectories(name)
  const setup = providers[name](origin, dirs)
  if (!setup) {
    console.log(`[history-real-check] ${name}：没给可执行文件，跳过`)
    return
  }
  await talkInChild(name, origin)
  const talkedPath = path.join(dirs.temp, 'talked.json')
  assert.ok(fs.existsSync(talkedPath), '对话没聊完')
  const { nativeSessionId } = JSON.parse(fs.readFileSync(talkedPath, 'utf8'))
  // 工具发现星芒没了会自己退出，等它写完最后几行。
  await new Promise((resolve) => setTimeout(resolve, 2_000))
  const { createNativeChatHistoryReader } = require('../../dist-electron/native-chat/history/index.js')
  const requestsBefore = requestCount
  const filesBefore = snapshot(path.join(tempRoot, name))
  const history = createNativeChatHistoryReader({ ...setup.historyOptions, log: (event, detail) => console.log(event, detail) })
  const target = { providerId: name, nativeSessionId, projectFolder: dirs.project }
  const startedAt = Date.now()
  const result = await history.read(target)
  const elapsedMs = Date.now() - startedAt
  assert.equal(result.ok, true, JSON.stringify(result))
  if (keep) fs.writeFileSync(path.join(tempRoot, `${name}-history.json`), JSON.stringify(result.data, null, 1))
  compare(name, result.data, dirs)

  const paged = []
  for (let beforeMessageId; ;) {
    const page = await history.read({ ...target, limit: 4, ...(beforeMessageId ? { beforeMessageId } : {}) })
    assert.equal(page.ok, true, JSON.stringify(page))
    paged.unshift(...page.data.messages)
    if (!page.data.hasEarlier) break
    beforeMessageId = page.data.nextBeforeMessageId
  }
  assert.deepEqual(paged, result.data.messages, '一页一页往前翻，要跟一次读完一样')
  assert.equal((await history.read({ ...target, projectFolder: dirs.home })).ok, false, '换个文件夹不许读到')
  assert.equal(requestCount, requestsBefore, '读旧对话不许发模型请求')
  assert.deepEqual(snapshot(path.join(tempRoot, name)), filesBefore, '读旧对话不许改工具的记录')
  console.log(`[history-real-check] ${name}：${result.data.messages.length} 条全部对上，读一次 ${elapsedMs} 毫秒`)
}

function prepareDirectories(name) {
  return { home: makeDirectory(name, 'home'), project: makeDirectory(name, '项目 文件夹'), temp: makeDirectory(name, 'temp') }
}

if (talking) {
  const dirs = prepareDirectories(talking.name)
  await talk(providers[talking.name](talking.origin, dirs), dirs)
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
let failed = false
for (const name of only ? [only] : Object.keys(providers)) {
  try {
    await check(name, origin)
  } catch (error) {
    failed = true
    console.error(`[history-real-check] ${name} 失败：`, error)
  }
}
server.closeAllConnections()
server.close()
if (keep || failed) console.log(`[history-real-check] 原始记录在 ${tempRoot}`)
else fs.rmSync(tempRoot, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
