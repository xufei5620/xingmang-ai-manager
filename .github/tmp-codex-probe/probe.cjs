// 临时：对比两版 Codex 桌面端 Mac 包（中文资源、开关、自带 CLI、新增词条），核完就删
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const [oldRoot, newRoot] = process.argv.slice(2)

function findApp(root) {
  const app = fs.readdirSync(root).find((n) => n.endsWith('.app'))
  if (!app) throw new Error('no .app in ' + root)
  return path.join(root, app)
}

function plistValue(file, key) {
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  const m = text.match(new RegExp('<key>' + key + '</key>\\s*<string>([^<]*)</string>'))
  return m ? m[1] : null
}

function readAsar(file) {
  const fd = fs.openSync(file, 'r')
  const head = Buffer.alloc(16)
  fs.readSync(fd, head, 0, 16, 0)
  const headerPickleSize = head.readUInt32LE(4)
  const buf = Buffer.alloc(headerPickleSize)
  fs.readSync(fd, buf, 0, headerPickleSize, 8)
  const strLen = buf.readUInt32LE(4)
  const header = JSON.parse(buf.subarray(8, 8 + strLen).toString('utf8'))
  const base = 8 + headerPickleSize
  const members = new Map()
  function walk(node, prefix) {
    for (const [name, child] of Object.entries(node.files || {})) {
      const p = prefix ? prefix + '/' + name : name
      if (child.files) walk(child, p)
      else if (!child.link) members.set(p, child)
    }
  }
  walk(header, '')
  function read(member) {
    const node = members.get(member)
    if (!node) return null
    if (node.unpacked) {
      const up = path.join(file + '.unpacked', member)
      return fs.existsSync(up) ? fs.readFileSync(up) : null
    }
    const out = Buffer.alloc(node.size)
    fs.readSync(fd, out, 0, node.size, base + Number(node.offset))
    return out
  }
  return { members, read }
}

function normalize(name) {
  return name.replace(/([._-])(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{6,}(?=[._/-]|$)/g, '$1<h>')
}

function decode(buf) {
  if (!buf) return null
  const tries = [
    ['gunzip', () => zlib.gunzipSync(buf)],
    ['inflate', () => zlib.inflateSync(buf)],
    ['inflateRaw', () => zlib.inflateRawSync(buf)],
    ['brotli', () => zlib.brotliDecompressSync(buf)],
    ['plain', () => buf],
  ]
  for (const [how, fn] of tries) {
    try {
      const text = fn().toString('utf8')
      const json = JSON.parse(text)
      return { how, json }
    } catch {}
  }
  return { how: 'unknown', magic: buf.subarray(0, 16).toString('hex') }
}

function flatten(obj, prefix = '', out = {}) {
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? prefix + '.' + k : k, out)
  } else out[prefix] = obj
  return out
}

function info(root) {
  const app = findApp(root)
  const contents = path.join(app, 'Contents')
  const res = path.join(contents, 'Resources')
  const fw = path.join(contents, 'Frameworks', 'Electron Framework.framework')
  const result = {
    app: path.basename(app),
    short: plistValue(path.join(contents, 'Info.plist'), 'CFBundleShortVersionString'),
    build: plistValue(path.join(contents, 'Info.plist'), 'CFBundleVersion'),
    bundleId: plistValue(path.join(contents, 'Info.plist'), 'CFBundleIdentifier'),
    electron: plistValue(path.join(fw, 'Versions', 'A', 'Resources', 'Info.plist'), 'CFBundleVersion'),
    resources: fs.readdirSync(res).filter((n) => !n.endsWith('.lproj')).sort(),
    contents, res, fw,
  }
  result.appAsar = fs.existsSync(path.join(res, 'app.asar')) ? readAsar(path.join(res, 'app.asar')) : null
  result.webAsar = fs.existsSync(path.join(res, 'webview.asar')) ? readAsar(path.join(res, 'webview.asar')) : null
  return result
}

function section(title) { console.log('\n===== ' + title + ' =====') }

const O = info(oldRoot)
const N = info(newRoot)

section('versions')
for (const [label, x] of [['old', O], ['new', N]]) {
  console.log(label, JSON.stringify({ app: x.app, short: x.short, build: x.build, bundleId: x.bundleId, electron: x.electron }))
  console.log(label, 'Resources:', x.resources.join(', '))
}

section('package.json in app.asar')
for (const [label, x] of [['old', O], ['new', N]]) {
  const pkg = x.appAsar && x.appAsar.read('package.json')
  if (!pkg) { console.log(label, 'no package.json'); continue }
  const j = JSON.parse(pkg.toString('utf8'))
  const slim = {}
  for (const [k, v] of Object.entries(j)) if (!/dependencies/i.test(k)) slim[k] = v
  console.log(label, JSON.stringify(slim).slice(0, 3000))
}

function diffMembers(label, a, b) {
  section('member diff: ' + label)
  if (!a || !b) { console.log('missing archive', !!a, !!b); return }
  const na = new Set([...a.members.keys()].map(normalize))
  const nb = new Set([...b.members.keys()].map(normalize))
  const added = [...nb].filter((x) => !na.has(x)).sort()
  const removed = [...na].filter((x) => !nb.has(x)).sort()
  console.log('old count', a.members.size, 'new count', b.members.size, 'added', added.length, 'removed', removed.length)
  console.log('ADDED:\n  ' + added.slice(0, 250).join('\n  '))
  console.log('REMOVED:\n  ' + removed.slice(0, 250).join('\n  '))
}
diffMembers('app.asar', O.appAsar, N.appAsar)
diffMembers('webview.asar', O.webAsar, N.webAsar)

section('locales in webview.asar')
const localeNames = (x) => x.webAsar ? [...x.webAsar.members.keys()].filter((n) => /assets\/locales\//.test(n)) : []
console.log('old:\n  ' + localeNames(O).join('\n  '))
console.log('new:\n  ' + localeNames(N).join('\n  '))

function localeJson(x, tag) {
  const name = localeNames(x).find((n) => new RegExp('/' + tag + '[._]').test(n))
  if (!name) return { name: null }
  const d = decode(x.webAsar.read(name))
  return { name, ...d }
}

section('locale decode + key diff')
const oEn = localeJson(O, 'en-US').json ? localeJson(O, 'en-US') : localeJson(O, 'en')
const nEn = localeJson(N, 'en-US').json ? localeJson(N, 'en-US') : localeJson(N, 'en')
const oZh = localeJson(O, 'zh-CN')
const nZh = localeJson(N, 'zh-CN')
for (const [label, d] of [['oldEn', oEn], ['newEn', nEn], ['oldZh', oZh], ['newZh', nZh]]) {
  console.log(label, d.name, d.how, d.magic || '', d.json ? Object.keys(flatten(d.json)).length + ' keys' : '')
}
if (nEn.json) {
  const of = oEn.json ? flatten(oEn.json) : {}
  const nf = flatten(nEn.json)
  const zf = nZh.json ? flatten(nZh.json) : {}
  const added = Object.keys(nf).filter((k) => !(k in of))
  const removed = Object.keys(of).filter((k) => !(k in nf))
  const changed = Object.keys(nf).filter((k) => k in of && of[k] !== nf[k])
  console.log('en keys added', added.length, 'removed', removed.length, 'changed', changed.length)
  const missingZh = Object.keys(nf).filter((k) => !(k in zf))
  console.log('new zh-CN missing keys vs en', missingZh.length)
  console.log('--- ADDED (key | en | zh)')
  for (const k of added.slice(0, 900)) console.log(k + ' | ' + String(nf[k]).replace(/\s+/g, ' ').slice(0, 220) + ' | ' + String(zf[k] ?? '∅').replace(/\s+/g, ' ').slice(0, 120))
  console.log('--- REMOVED (key | en)')
  for (const k of removed.slice(0, 300)) console.log(k + ' | ' + String(of[k]).replace(/\s+/g, ' ').slice(0, 160))
  console.log('--- CHANGED (key | old -> new)')
  for (const k of changed.slice(0, 300)) console.log(k + ' | ' + String(of[k]).replace(/\s+/g, ' ').slice(0, 140) + ' -> ' + String(nf[k]).replace(/\s+/g, ' ').slice(0, 140))
}

const markers = ['72216192', 'enable_i18n', 'locale_source', 'codexLocalAccess', 'workCloudAccess', 'workLocalAccess',
  'conversationDetailMode', 'STEPS_PROSE', 'STEPS_COMMANDS', 'localeOverride', 'start a durable thread', 'hostId', 'durable',
  'imagegen', 'image_gen', 'model_provider', 'model_providers', 'OPENAI_API_KEY', 'remote-debugging', 'webview.asar',
  'CODEX_APP_SERVER_FORCE_CLI', 'chatgpt-sidebar-state', 'codex://', 'statsig', '__STATSIG__', 'getDynamicConfig', 'getLayer',
  'ab.chatgpt.com', 'forced_login_method', 'wire_api', 'requires_openai_auth', 'supports_websockets', 'experimental_bearer_token',
  'apiKey', 'api_key', 'Bedrock', 'Vertex', 'custom gateway', 'gateway', 'zh-CN', 'navigator.language', 'languages']

function countIn(archive, filter) {
  const counts = Object.fromEntries(markers.map((m) => [m, 0]))
  let bytes = 0
  if (!archive) return { counts, bytes }
  for (const name of archive.members.keys()) {
    if (!filter(name)) continue
    const buf = archive.read(name)
    if (!buf) continue
    bytes += buf.length
    const text = buf.toString('latin1')
    for (const m of markers) {
      let i = -1
      let c = 0
      while ((i = text.indexOf(m, i + 1)) !== -1) c++
      counts[m] += c
    }
  }
  return { counts, bytes }
}

const isJs = (n) => /\.(m?js|cjs)$/.test(n)

section('marker counts: webview JS (old / new)')
const wo = countIn(O.webAsar, (n) => n.startsWith('webview/') && isJs(n))
const wn = countIn(N.webAsar, (n) => n.startsWith('webview/') && isJs(n))
console.log('bytes old', wo.bytes, 'new', wn.bytes)
for (const m of markers) console.log(m.padEnd(36), String(wo.counts[m]).padStart(6), String(wn.counts[m]).padStart(6))

section('marker counts: main process app.asar (old / new)')
const mo = countIn(O.appAsar, (n) => isJs(n) && !n.includes('node_modules'))
const mn = countIn(N.appAsar, (n) => isJs(n) && !n.includes('node_modules'))
console.log('bytes old', mo.bytes, 'new', mn.bytes)
for (const m of markers) console.log(m.padEnd(36), String(mo.counts[m]).padStart(6), String(mn.counts[m]).padStart(6))

function contexts(archive, filter, needle, limit, width = 160) {
  const out = []
  if (!archive) return out
  for (const name of archive.members.keys()) {
    if (!filter(name)) continue
    const buf = archive.read(name)
    if (!buf) continue
    const text = buf.toString('latin1')
    let i = -1
    while ((i = text.indexOf(needle, i + 1)) !== -1 && out.length < limit) {
      out.push(name + ': ' + text.slice(Math.max(0, i - width), i + needle.length + width).replace(/\s+/g, ' '))
    }
  }
  return out
}

section('contexts in NEW main process')
for (const needle of ['remote-debugging', 'webview.asar', 'hasSwitch', 'localeOverride', 'CODEX_APP_SERVER_FORCE_CLI']) {
  console.log('## ' + needle)
  for (const line of contexts(N.appAsar, (n) => isJs(n) && !n.includes('node_modules'), needle, 6)) console.log('  ' + line)
}
section('contexts in NEW webview')
for (const needle of ['72216192', 'enable_i18n', 'localeOverride', 'conversationDetailMode']) {
  console.log('## ' + needle)
  for (const line of contexts(N.webAsar, (n) => n.startsWith('webview/') && isJs(n), needle, 4, 220)) console.log('  ' + line)
}

section('bundled codex binary')
function findCodexBinaries(x) {
  const hits = []
  function walk(dir, depth) {
    if (depth > 6) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) { if (!/\.framework$|\.lproj$/.test(e.name)) walk(p, depth + 1) }
      else if (/^codex(-[a-z0-9-]+)?$/.test(e.name)) hits.push(p)
    }
  }
  walk(x.contents, 0)
  return hits
}
for (const [label, x] of [['old', O], ['new', N]]) {
  for (const bin of findCodexBinaries(x)) {
    const buf = fs.readFileSync(bin)
    const text = buf.toString('latin1')
    const versions = {}
    for (const m of text.matchAll(/(?<![0-9.])0\.1[6-9][0-9]\.[0-9]+(?:-alpha\.[0-9]+(?:\.[0-9]+)?)?(?![0-9])/g)) versions[m[0]] = (versions[m[0]] || 0) + 1
    const top = Object.entries(versions).sort((a, b) => b[1] - a[1]).slice(0, 6)
    const sys = [...new Set([...text.matchAll(/skills\/\.system\/([a-z0-9_-]+)/g)].map((m) => m[1]))]
    const keys = ['localeOverride', 'conversationDetailMode', 'model_providers', 'wire_api', 'env_key', 'experimental_bearer_token', 'supports_websockets', 'requires_openai_auth', 'forced_login_method', 'skills.config', 'imagegen', 'image_generation', 'xhigh', 'max_conversation_width', 'daemon_updates', 'strict-config', 'legacy config']
    const present = keys.map((k) => k + '=' + (text.includes(k) ? 'Y' : 'n')).join(' ')
    console.log(label, path.relative(x.contents, bin), (buf.length / 1048576).toFixed(1) + 'MB', 'versions', JSON.stringify(top))
    console.log('   system skills:', sys.join(', '))
    console.log('   keys:', present)
  }
}

section('electron fuses')
for (const [label, x] of [['old', O], ['new', N]]) {
  const bin = path.join(x.fw, 'Versions', 'A', 'Electron Framework')
  if (!fs.existsSync(bin)) { console.log(label, 'no framework binary'); continue }
  const buf = fs.readFileSync(bin)
  const sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX')
  let i = buf.indexOf(sentinel)
  const out = []
  while (i !== -1) {
    const ver = buf[i + sentinel.length]
    const len = buf[i + sentinel.length + 1]
    out.push('v' + ver + ':' + buf.subarray(i + sentinel.length + 2, i + sentinel.length + 2 + len).toString('latin1'))
    i = buf.indexOf(sentinel, i + 1)
  }
  console.log(label, out.join(' | '), '(order: RunAsNode, CookieEncryption, NodeOptions, NodeCliInspect, AsarIntegrity, OnlyLoadAppFromAsar, BrowserV8Snapshot, FileProtocolPrivileges, WasmTrapHandlers)')
}
