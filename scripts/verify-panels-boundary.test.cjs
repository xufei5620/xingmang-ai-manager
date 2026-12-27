const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const repoRoot = path.resolve(__dirname, '..')
const panelsRoot = path.join(repoRoot, 'xingmang', 'panels')
/** 会进安装包的目录。preview、testing、scripts、fixtures 只在开发时用。 */
const shippedDirectories = ['app', 'ui', 'pages', 'styles']
const allowedPackages = new Set(['react', 'react-dom'])
/** 排版 AI 写的 Markdown 用的两个包，只许这一个文件用：链接、图片、HTML 怎么处理都收在那里。 */
const filePackages = new Map([['pages/conversation/Markdown.tsx', new Set(['react-markdown', 'remark-gfm'])]])

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name)
    return entry.isDirectory() ? walk(file) : [file]
  })
}

function shippedFiles(pattern) {
  return shippedDirectories.flatMap((name) => walk(path.join(panelsRoot, name))).filter((file) => pattern.test(file) && !/\.test\.tsx?$/.test(file))
}

function readImports(source) {
  return [...source.matchAll(/(?:^|[\n;])\s*(?:import|export)\b\s*(type\b\s*)?(?:[^'"`;]*?\bfrom\s*)?(['"])([^'"]+)\2|\bimport\s*\(\s*(['"`])([^'"`]+)\4/g)]
    .map((match) => ({ specifier: match[3] ?? match[5], typeOnly: Boolean(match[1]) }))
}

function relative(file) {
  return path.relative(repoRoot, file).replaceAll('\\', '/')
}

test('imports are found whichever quotes and spacing they are written with', () => {
  const source = [
    "import { a } from './a'",
    'import { b } from "./b"',
    'import type { C } from "./c"',
    'import "./d.css"',
    'export * from "./e"',
    'import{f}from"./f"; import * as g from "./g"',
    'const h = import("./h")',
    'const i = import(`./i`)',
    "export const label = 'not-an-import'",
  ].join('\n')
  assert.deepEqual(readImports(source).map(({ specifier }) => specifier), ['./a', './b', './c', './d.css', './e', './f', './g', './h', './i'])
  assert.deepEqual(readImports(source).filter(({ typeOnly }) => typeOnly).map(({ specifier }) => specifier), ['./c'])
})

test('panels only import React, each other, and types from xingmang/core', () => {
  const files = shippedFiles(/\.tsx?$/)
  assert.ok(files.length > 0, 'xingmang/panels 里应当有界面源码')
  for (const file of files) {
    const extraPackages = filePackages.get(path.relative(panelsRoot, file).replaceAll('\\', '/'))
    for (const { specifier, typeOnly } of readImports(fs.readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) {
        const core = specifier.startsWith('@xingmang/core/') || specifier === '@xingmang/core'
        assert.ok(allowedPackages.has(specifier) || extraPackages?.has(specifier) || (core && typeOnly), `${relative(file)} 不许引入 ${specifier}`)
        continue
      }
      const target = path.relative(panelsRoot, path.resolve(path.dirname(file), specifier)).replaceAll('\\', '/')
      const [area] = target.split('/')
      if (target.startsWith('../core/')) assert.ok(typeOnly, `${relative(file)} 只许从 xingmang/core 引入类型`)
      else assert.ok([...shippedDirectories, 'assets'].includes(area), `${relative(file)} 不许引入 ${target}`)
    }
  }
})

test('shared parts in ui/ do not depend on any page', () => {
  for (const file of walk(path.join(panelsRoot, 'ui')).filter((name) => /\.tsx?$/.test(name))) {
    for (const { specifier } of readImports(fs.readFileSync(file, 'utf8'))) {
      assert.equal(/\.\.\/(?:app|pages)\//.test(specifier), false, `${relative(file)} 是公用部件，不许引入 ${specifier}`)
    }
  }
})

test('panels never touch the network, storage, the host bridge, or credentials directly', () => {
  const forbidden = [
    { label: '直接联网', pattern: /\b(?:fetch|sendBeacon)\s*\(|\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource)\b/ },
    { label: '浏览器存储', pattern: /\b(?:localStorage|sessionStorage|indexedDB)\b/ },
    { label: '宿主桥', pattern: /\bwindow\.xingmang\b|\bipcRenderer\b/ },
    { label: '密钥', pattern: /\b(?:apiKey|accessToken|refreshToken)\b|Bearer\s/ },
    { label: '直接写 HTML', pattern: /\bdangerouslySetInnerHTML\b|\.innerHTML\b/ },
  ]
  for (const file of shippedFiles(/\.tsx?$/)) {
    const source = fs.readFileSync(file, 'utf8')
    for (const { label, pattern } of forbidden) assert.equal(pattern.test(source), false, `${relative(file)} 不许${label}`)
  }
})

// 上面那条不许界面碰密钥。唯一的例外是客户自己填的那把（AGENTS.md I3 的登记，Alex 2026-12-27 同意）：只从弹窗进主进程，
// 不回来。它只许叫 ownApiKey、只许出现在这几个文件里；要加文件、换名字，先去那条登记里写明。
test('only the registered dialog and its channel handle the key a customer types in', () => {
  const allowed = [
    'xingmang/core/agents-contract.ts',
    'xingmang/panels/host/pages/AgentsPage.tsx',
    'xingmang/panels/pages/agents/OwnKeyDialog.tsx',
    'xingmang/panels/preview/pages/agents.tsx',
  ]
  const found = walk(path.join(repoRoot, 'xingmang'))
    .filter((file) => /\.tsx?$/.test(file) && /ownApiKey/i.test(fs.readFileSync(file, 'utf8')))
    .map(relative).sort()
  assert.deepEqual(found, allowed)
  // 契约里只有交进来的那一处：快照、事件、返回内容里都没有它。
  assert.equal(fs.readFileSync(path.join(repoRoot, allowed[0]), 'utf8').match(/ownApiKey/g).length, 1)
})

test('panels styles load nothing from the internet', () => {
  for (const file of shippedFiles(/\.css$/)) {
    const source = fs.readFileSync(file, 'utf8')
    assert.equal(/url\(\s*['"]?(?:https?:)?\/\//.test(source), false, `${relative(file)} 不许从网上加载图片或字体`)
  }
})

// Windows and macOS ignore case in file names, so there './Transcript' may load transcript.ts instead of Transcript.tsx. Linux never shows it.
test('no two modules in xingmang differ only by letter case', () => {
  const seen = new Map()
  for (const file of walk(path.join(repoRoot, 'xingmang')).filter((name) => /\.(?:tsx?|css)$/.test(name))) {
    const name = relative(file).replace(/\.tsx?$/, '')
    const other = seen.get(name.toLowerCase())
    assert.ok(other === undefined || other === name, `${relative(file)} 和 ${other} 只差大小写，Windows 和 Mac 上会认错`)
    seen.set(name.toLowerCase(), name)
  }
})

function hostFiles(pattern) {
  return walk(path.join(panelsRoot, 'host')).filter((file) => pattern.test(file) && !/\.test\.tsx?$/.test(file))
}

test('host/ only imports React, panels internals, and types from xingmang/core (never fixtures/preview)', () => {
  const hostAllowedPackages = new Set(['react', 'react-dom', 'react-dom/client'])
  const files = hostFiles(/\.tsx?$/)
  assert.ok(files.length > 0, 'xingmang/panels/host 里应当有正式入口源码')
  for (const file of files) {
    for (const { specifier, typeOnly } of readImports(fs.readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) {
        const core = specifier.startsWith('@xingmang/core/') || specifier === '@xingmang/core'
        assert.ok(hostAllowedPackages.has(specifier) || (core && typeOnly), `${relative(file)} 不许引入 ${specifier}`)
        continue
      }
      const target = path.relative(panelsRoot, path.resolve(path.dirname(file), specifier)).replaceAll('\\', '/')
      const [area] = target.split('/')
      if (target.startsWith('../core/')) assert.ok(typeOnly, `${relative(file)} 只许从 xingmang/core 引入类型`)
      else assert.ok(['host', ...shippedDirectories, 'assets'].includes(area), `${relative(file)} 不许引入 ${target}`)
    }
  }
})

test('host/ uses window.xingmangUi without touching legacy bridge, network, storage, or credentials', () => {
  const forbidden = [
    { label: '直接联网', pattern: /\b(?:fetch|sendBeacon)\s*\(|\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource)\b/ },
    { label: '浏览器存储', pattern: /\b(?:localStorage|sessionStorage|indexedDB)\b/ },
    { label: '旧主进程桥或预览桥', pattern: /\bwindow\.xingmang(?:\.|\[|\b(?![A-Za-z0-9_]))|\bwindow\.xingmangPlatform\b|\bwindow\.xingmangPreview\b|\bipcRenderer\b/ },
    { label: '密钥', pattern: /\b(?:apiKey|accessToken|refreshToken)\b|Bearer\s/ },
    { label: '直接写 HTML', pattern: /\bdangerouslySetInnerHTML\b|\.innerHTML\b/ },
  ]
  for (const file of hostFiles(/\.tsx?$/)) {
    const source = fs.readFileSync(file, 'utf8')
    for (const { label, pattern } of forbidden) assert.equal(pattern.test(source), false, `${relative(file)} 不许${label}`)
  }
})
