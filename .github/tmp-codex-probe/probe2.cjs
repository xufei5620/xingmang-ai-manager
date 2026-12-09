// 临时：第二轮，对比两版 Codex 桌面端 Mac 包的界面词条（新增了哪些文字）和几处关键代码，核完就删
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const [oldRoot, newRoot] = process.argv.slice(2)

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
    if (!node || node.unpacked) return null
    const out = Buffer.alloc(node.size)
    fs.readSync(fd, out, 0, node.size, base + Number(node.offset))
    return out
  }
  return { members, read }
}

function open(root) {
  const app = fs.readdirSync(root).find((n) => n.endsWith('.app'))
  const res = path.join(root, app, 'Contents', 'Resources')
  return { web: readAsar(path.join(res, 'webview.asar')), main: readAsar(path.join(res, 'app.asar')) }
}

function gunzipJson(buf) { return JSON.parse(zlib.gunzipSync(buf).toString('utf8')) }

function shape(v) {
  if (Array.isArray(v)) return 'array(' + v.length + ') first=' + JSON.stringify(v.slice(0, 3)).slice(0, 200)
  if (v && typeof v === 'object') return 'object keys=' + JSON.stringify(Object.keys(v).slice(0, 8)) + ' sample=' + JSON.stringify(v).slice(0, 300)
  return typeof v
}

function localeMaps(x, tag) {
  const names = [...x.web.members.keys()].filter((n) => n.startsWith('webview/assets/locales/'))
  const keyFiles = names.filter((n) => /\/keys\.[0-9a-f]+\.json\.codex-gzip$/.test(n))
  const result = new Map()
  for (const kf of keyFiles) {
    const hash = kf.match(/keys\.([0-9a-f]+)\.json/)[1]
    const keys = gunzipJson(x.web.read(kf))
    const lf = names.find((n) => n.includes('/' + tag + '.keys.' + hash + '.'))
    const vals = lf ? gunzipJson(x.web.read(lf)) : null
    console.log(tag, hash, 'keys:', shape(keys), '| values:', vals ? shape(vals) : 'none')
    const ids = Array.isArray(keys) ? keys : (keys && Array.isArray(keys.keys) ? keys.keys : Object.keys(keys || {}))
    const arr = Array.isArray(vals) ? vals : (vals && Array.isArray(vals.values) ? vals.values : null)
    ids.forEach((id, i) => {
      let v = null
      if (arr) v = arr[i]
      else if (vals && typeof vals === 'object') v = vals[id]
      result.set(String(id), v)
    })
  }
  return result
}

function defaultMessages(x) {
  const map = new Map()
  for (const name of x.web.members.keys()) {
    if (!/^webview\/.*\.m?js$/.test(name)) continue
    const text = x.web.read(name).toString('utf8')
    for (const m of text.matchAll(/id:"([^"]{3,160})",defaultMessage:"((?:[^"\\]|\\.){0,400})"/g)) if (!map.has(m[1])) map.set(m[1], m[2])
    for (const m of text.matchAll(/defaultMessage:"((?:[^"\\]|\\.){0,400})",id:"([^"]{3,160})"/g)) if (!map.has(m[2])) map.set(m[2], m[1])
  }
  return map
}

const O = open(oldRoot)
const N = open(newRoot)

console.log('===== locale structure =====')
const oz = localeMaps(O, 'zh-CN')
const nz = localeMaps(N, 'zh-CN')
console.log('old ids', oz.size, 'new ids', nz.size)
const nd = defaultMessages(N)
const od = defaultMessages(O)
console.log('defaultMessage ids old', od.size, 'new', nd.size)

const idsOld = new Set([...oz.keys(), ...od.keys()])
const added = [...new Set([...nz.keys(), ...nd.keys()])].filter((id) => !idsOld.has(id)).sort()
const removed = [...idsOld].filter((id) => !nz.has(id) && !nd.has(id)).sort()
const groups = {}
for (const id of added) { const g = id.split('.').slice(0, 2).join('.'); groups[g] = (groups[g] || 0) + 1 }
console.log('\n===== added ids by group =====')
console.log(Object.entries(groups).sort((a, b) => b[1] - a[1]).map(([g, c]) => g + ':' + c).join('  '))
console.log('\n===== ADDED (id | en | zh) total', added.length, '=====')
for (const id of added.slice(0, 1200)) {
  const en = nd.get(id)
  const zh = nz.get(id)
  console.log(id + ' | ' + String(en ?? '∅').replace(/\s+/g, ' ').slice(0, 200) + ' | ' + String(zh ?? '∅').replace(/\s+/g, ' ').slice(0, 120))
}
console.log('\n===== REMOVED ids total', removed.length, '=====')
const rgroups = {}
for (const id of removed) { const g = id.split('.').slice(0, 2).join('.'); rgroups[g] = (rgroups[g] || 0) + 1 }
console.log(Object.entries(rgroups).sort((a, b) => b[1] - a[1]).map(([g, c]) => g + ':' + c).join('  '))
for (const id of removed.slice(0, 300)) console.log(id + ' | ' + String(od.get(id) ?? oz.get(id) ?? '∅').replace(/\s+/g, ' ').slice(0, 160))

const untranslated = [...nd.keys()].filter((id) => !nz.has(id))
console.log('\nnew defaultMessage ids with no zh-CN entry:', untranslated.length)

function count(archive, filter, needle) {
  let c = 0
  for (const name of archive.members.keys()) {
    if (!filter(name)) continue
    const buf = archive.read(name)
    if (!buf) continue
    const text = buf.toString('latin1')
    let i = -1
    while ((i = text.indexOf(needle, i + 1)) !== -1) c++
  }
  return c
}
function contexts(archive, filter, needle, limit, width) {
  const out = []
  for (const name of archive.members.keys()) {
    if (!filter(name)) continue
    const buf = archive.read(name)
    if (!buf) continue
    const text = buf.toString('latin1')
    let i = -1
    while ((i = text.indexOf(needle, i + 1)) !== -1 && out.length < limit) out.push(name + ': ' + text.slice(Math.max(0, i - width), i + needle.length + width).replace(/\s+/g, ' '))
  }
  return out
}
const isWeb = (n) => /^webview\/.*\.m?js$/.test(n)
const isMain = (n) => /\.(m?js|cjs)$/.test(n) && !n.includes('node_modules')

console.log('\n===== extra marker counts (web old/new, main old/new) =====')
for (const m of ['STEPS_EXECUTION', 'gateway_setup_wizard', 'bedrock_setup_wizard', 'gcp_setup_wizard', 'api_key_model_discovery', 'customProvider', 'custom_provider', 'apiKeyLogin', 'loginWithApiKey', 'Sign in with API key', 'Use API key', 'OPENAI_API_KEY', 'model_catalog_json', 'imagegen', 'image_generation', 'in_app_updates', 'enable_request_compression', 'responses-lite', 'remote_compaction', 'CODEX_HOME', 'codex-app-server', 'remote-control', 'pets', 'realtimeVoice', 'computer_use', 'browser_use']) {
  console.log(m.padEnd(30), String(count(O.web, isWeb, m)).padStart(6), String(count(N.web, isWeb, m)).padStart(6), String(count(O.main, isMain, m)).padStart(6), String(count(N.main, isMain, m)).padStart(6))
}

console.log('\n===== NEW main: OPENAI_API_KEY =====')
for (const l of contexts(N.main, isMain, 'OPENAI_API_KEY', 4, 260)) console.log('  ' + l)
console.log('\n===== NEW main: image_gen (first 10) =====')
for (const l of contexts(N.main, isMain, 'image_gen', 10, 160)) console.log('  ' + l)
console.log('\n===== NEW web: STEPS_EXECUTION (first 4) =====')
for (const l of contexts(N.web, isWeb, 'STEPS_EXECUTION', 4, 200)) console.log('  ' + l)
console.log('\n===== NEW web: gateway_setup_wizard (first 4) =====')
for (const l of contexts(N.web, isWeb, 'gateway_setup_wizard', 4, 200)) console.log('  ' + l)
