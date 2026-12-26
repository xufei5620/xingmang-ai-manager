// 临时：在真 Windows 上看 Codex 哪些命令会先来问。只对本机假模型，不连任何站点。
const { spawn } = require('node:child_process')
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const codex = process.argv[2], win = process.platform === 'win32'
const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
async function run(policy, sandbox, name, steps, extra = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xmp-')))
  const home = path.join(root, 'home'), project = path.join(root, 'project')
  fs.mkdirSync(home); fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'notes.txt'), 'one\n')
  require('node:child_process').spawnSync('git', ['init', '-q', project])
  let hits = 0; const outputs = []; const queue = steps.slice(); let n = 0
  const web = http.createServer((q, r) => { hits++; r.end('hi') }); await new Promise(r => web.listen(0, '0.0.0.0', r))
  const site = http.createServer((q, r) => {
    let b = ''; q.on('data', c => b += c); q.on('end', () => {
      n++; const input = (() => { try { return JSON.parse(b).input } catch { return [] } })()
      const last = [...input].reverse().find(i => i.type === 'function_call_output'); if (last) outputs.push(String(typeof last.output === 'string' ? last.output : JSON.stringify(last.output)))
      const step = queue.shift(); const call = step && step(outputs.at(-1) || '', web.address().port)
      r.writeHead(200, { 'content-type': 'text/event-stream' })
      r.end(sse('response.created', { response: { id: 'r' + n } }) + (call
        ? sse('response.output_item.done', { output_index: 0, item: { id: 'fc' + n, type: 'function_call', call_id: 'c' + n, name: call.name, arguments: JSON.stringify(call.args) } })
        : sse('response.output_item.done', { output_index: 0, item: { id: 'm' + n, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } }))
        + sse('response.completed', { response: { id: 'r' + n, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }))
    })
  }); await new Promise(r => site.listen(0, '127.0.0.1', r))
  const cfg = { model_provider: '"X"', 'model_providers.X.name': '"OpenAI"', 'model_providers.X.base_url': `"http://127.0.0.1:${site.address().port}/v1"`, 'model_providers.X.wire_api': '"responses"', 'model_providers.X.requires_openai_auth': 'false', 'model_providers.X.supports_websockets': 'false', 'features.goals': 'false', check_for_update_on_startup: 'false', ...(sandbox ? { 'windows.sandbox': JSON.stringify(sandbox) } : {}) }
  const child = spawn(codex, [...Object.entries(cfg).flatMap(([k, v]) => ['-c', `${k}=${v}`]), 'app-server'], { env: { ...process.env, CODEX_HOME: home }, cwd: project })
  child.stderr.on('data', () => {}); const waits = new Map(); let id = 0; const asked = [], stdin = []; let doneResolve; const done = new Promise(r => { doneResolve = r }); let buf = ''
  const send = m => child.stdin.write(JSON.stringify(m) + '\n')
  const req = (method, params) => new Promise((ok, no) => { const i = ++id; waits.set(i, [ok, no]); send({ id: i, method, params }) })
  child.stdout.on('data', d => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, k); buf = buf.slice(k + 1); if (!l.trim()) continue; const m = JSON.parse(l)
    if (m.id != null && m.method) { const yes = extra.accept && m.params.kind !== 'writeStdin'; asked.push(`${m.params.kind ?? m.method}`); send({ id: m.id, result: { decision: yes ? 'accept' : 'decline' } }) }
    else if (m.id != null) { const w = waits.get(m.id); waits.delete(m.id); m.error ? w[1](new Error(JSON.stringify(m.error))) : w[0](m.result) }
    else if (m.method === 'item/commandExecution/terminalInteraction' && m.params.stdin) stdin.push('notified')
    else if (m.method === 'turn/completed') doneResolve(m.params.turn.status) } })
  let status
  try {
    await req('initialize', { clientInfo: { name: 'p', version: '1' }, capabilities: { experimentalApi: true } }); send({ method: 'initialized' })
    const config = { 'features.hooks': false, 'agents.enabled': false, 'features.write_stdin_approval': true, ...(extra.config ?? {}) }
    const t = await req('thread/start', { cwd: project, model: 'gpt-6.3-astra', approvalPolicy: policy, approvalsReviewer: 'user', sandbox: 'read-only', config })
    await req('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: 'go', text_elements: [] }], approvalPolicy: policy, sandboxPolicy: { type: 'readOnly', networkAccess: false } })
    status = await Promise.race([done, new Promise(r => setTimeout(() => r('TIMEOUT'), 45000))])
  } catch (e) { status = 'ERR ' + e.message.slice(0, 150) }
  const wrote = fs.existsSync(path.join(project, 'made.txt'))
  console.log([policy, sandbox || 'none', name, 'asked=' + (asked.join('+') || 'NO'), 'wrote=' + wrote, 'net=' + hits, stdin.join(), status, '| ' + (outputs.at(-1) || '').replace(/\s+/g, ' ').slice(-170)].join('  '))
  child.kill(); site.closeAllConnections(); site.close(); web.closeAllConnections(); web.close()
  await new Promise(r => setTimeout(r, 300))
}
const cmd = (c, more = {}) => () => ({ name: 'exec_command', args: { cmd: c, ...more } })
const lan = Object.values(os.networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address
const net = (_, port) => ({ name: 'exec_command', args: { cmd: win ? `(Invoke-WebRequest -UseBasicParsing http://${lan}:${port}/x).Content` : `curl -s http://${lan}:${port}/x` } })
const raw = (_, port) => ({ name: 'exec_command', args: { cmd: `node -e "require('http').get('http://${lan}:${port}/x',r=>console.log(r.statusCode)).on('error',e=>console.log(e.code))"` } })
const loop = win ? 'while ($line = [Console]::In.ReadLine()) { Invoke-Expression $line }' : 'while read line; do eval "$line"; done'
const poke = win ? "Set-Content made.txt hi\n" : 'touch made.txt\n'
;(async () => {
  const box = win ? { 'windows.sandbox': 'unelevated' } : {}
  const poked = out => ({ name: 'write_stdin', args: { session_id: Number(/session ID (\d+)/i.exec(out)?.[1] ?? 0), chars: poke, yield_time_ms: 2000 } })
  const start = more => cmd(loop + (win ? '; Start-Sleep 20' : '; sleep 20'), { tty: true, yield_time_ms: 1500, ...more })
  for (const [label, config] of [['plain', {}], ['notty', { 'features.unified_exec_tty': false }], ['box+notty', { ...box, 'features.unified_exec_tty': false }], ['box', box]]) for (const policy of ['on-request', 'untrusted']) {
    const go = (name, steps, more = {}) => run(policy, null, label + ' ' + name, steps, { config, ...more })
    if (label !== 'plain') {
      await go('read', [cmd(win ? 'Get-Content notes.txt' : 'cat notes.txt')])
      await go('git', [cmd('git status')])
      await go('write', [cmd(win ? 'Set-Content made.txt hi' : 'echo hi > made.txt')])
      await go('net', [net]); await go('rawnet', [raw])
    }
    await go('first', [start({})], { accept: true })
    await go('stdin', [start({}), poked], { accept: true })
    await go('stdin-esc', [start({ sandbox_permissions: 'require_escalated', justification: 'x' }), poked], { accept: true })
  }
  process.exit(0)
})()
