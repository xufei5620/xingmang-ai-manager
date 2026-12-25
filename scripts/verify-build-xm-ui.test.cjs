const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const repoRoot = path.resolve(__dirname, '..')
const icRoot = path.join(repoRoot, 'vendor', 'infinite-canvas')
const buildScriptPath = path.join(icRoot, 'scripts', 'build-xm-ui.mjs')

let buildModPromise = null
function loadBuildMod() {
  if (!buildModPromise) {
    buildModPromise = import(pathToFileURL(buildScriptPath).href)
  }
  return buildModPromise
}

test('parseBuildXmArgs fixes output to dist-xm-ui and rejects --outDir and unknown CLI args before touching disk', async () => {
  const { parseBuildXmArgs, fixedOutDir } = await loadBuildMod()
  assert.deepEqual(parseBuildXmArgs([]), { outDir: path.join(icRoot, 'dist-xm-ui') })
  assert.equal(fixedOutDir, path.join(icRoot, 'dist-xm-ui'))

  for (const badArgs of [['--outDir', 'custom-out'], ['--outDir=evil'], ['--unknown'], ['dist-custom']]) {
    assert.throws(() => parseBuildXmArgs(badArgs), /不接受任何命令行参数/)
  }

  const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-build-cli-'))
  const evilTarget = path.join(sentinelDir, 'evil-out')
  try {
    assert.throws(
      () =>
        execFileSync(process.execPath, [buildScriptPath, '--outDir', evilTarget], {
          cwd: icRoot,
          stdio: 'pipe',
          encoding: 'utf8',
        }),
      (err) => {
        const stderr = String(err.stderr || err.message || '')
        assert.match(stderr, /不接受任何命令行参数/)
        return true
      },
    )
    assert.equal(fs.existsSync(evilTarget), false)
  } finally {
    fs.rmSync(sentinelDir, { recursive: true, force: true })
  }
})

test('scanJsAst blocks every doc 05 §4 forbidden pattern and malformed JS parse errors', async () => {
  const { scanJsAst } = await loadBuildMod()
  const knownFiles = new Set(['index.html', 'assets/main.js', 'assets/chunk-ok.js'])

  const cases = [
    {
      name: 'js-parse-error',
      code: 'const broken = ;',
      expectedRule: 'js-parse-error',
    },
    {
      name: 'dynamic-model-script-path (packages)',
      code: 'const p = "packages/model-runtime/src/script.ts"; export { p };',
      expectedRule: 'dynamic-model-script-path',
    },
    {
      name: 'dynamic-model-script-path (pkg import)',
      code: 'const p = "@infinite-canvas/model-runtime/script"; export { p };',
      expectedRule: 'dynamic-model-script-path',
    },
    {
      name: 'model-runtime-runScript (call)',
      code: 'export function f(h) { return runScript({ script: "x" }, h); }',
      expectedRule: 'model-runtime-runScript',
    },
    {
      name: 'model-runtime-runScript (member)',
      code: 'export function f(mod, h) { return mod.runScript({ script: "x" }, h); }',
      expectedRule: 'model-runtime-runScript',
    },
    {
      name: 'dynamic-new-Function (bare)',
      code: 'export const f = new Function("a", "return a + 1");',
      expectedRule: 'dynamic-new-Function',
    },
    {
      name: 'dynamic-new-Function (globalThis)',
      code: 'export const f = new globalThis.Function("return 1");',
      expectedRule: 'dynamic-new-Function',
    },
    {
      name: 'dynamic-new-Function (Reflect.construct)',
      code: 'export const f = Reflect.construct(Function, ["return 1"]);',
      expectedRule: 'dynamic-new-Function',
    },
    {
      name: 'dynamic-Function-call (direct)',
      code: 'export const f = Function("return 1")();',
      expectedRule: 'dynamic-Function-call',
    },
    {
      name: 'dynamic-Function-call (apply)',
      code: 'export const f = window.Function.apply(null, ["return 1"]);',
      expectedRule: 'dynamic-Function-call',
    },
    {
      name: 'dynamic-eval (direct)',
      code: 'export const x = eval("1 + 1");',
      expectedRule: 'dynamic-eval',
    },
    {
      name: 'dynamic-eval (indirect comma)',
      code: 'export const x = (0, eval)("1 + 1");',
      expectedRule: 'dynamic-eval',
    },
    {
      name: 'dynamic-eval (globalThis bracket)',
      code: 'export const x = globalThis["eval"]("1 + 1");',
      expectedRule: 'dynamic-eval',
    },
    {
      name: 'dynamic-eval (tagged template)',
      code: 'export const x = eval`1`;',
      expectedRule: 'dynamic-eval',
    },
    {
      name: 'node-vm (ESM import)',
      code: 'import vm from "node:vm"; export { vm };',
      expectedRule: 'node-vm',
    },
    {
      name: 'node-vm (require)',
      code: 'const vm = require("vm"); module.exports = vm;',
      expectedRule: 'node-vm',
    },
    {
      name: 'node-vm (runInNewContext)',
      code: 'export function r(vm) { return vm.runInNewContext("1+1"); }',
      expectedRule: 'node-vm',
    },
    {
      name: 'dynamic-import (variable)',
      code: 'export async function load(u) { return import(u); }',
      expectedRule: 'dynamic-import',
    },
    {
      name: 'dynamic-import (interpolated template)',
      code: 'export async function load(n) { return import(`./${n}.js`); }',
      expectedRule: 'dynamic-import',
    },
    {
      name: 'dynamic-import (external https URL)',
      code: 'export async function load() { return import("https://example.com/evil.js"); }',
      expectedRule: 'dynamic-import',
    },
    {
      name: 'dynamic-import (escaping dist-xm-ui)',
      code: 'export async function load() { return import("../../outside.js"); }',
      expectedRule: 'dynamic-import',
    },
    {
      name: 'dynamic-import (nonexistent local relative chunk)',
      code: 'export async function load() { return import("./missing-chunk.js"); }',
      expectedRule: 'dynamic-import',
    },
    {
      name: 'express-server-package',
      code: 'export const s = "@infinite-canvas/server";',
      expectedRule: 'express-server-package',
    },
    {
      name: 'web-shell-app',
      code: 'export const w = "@infinite-canvas/web";',
      expectedRule: 'web-shell-app',
    },
    {
      name: 'static-import (external https URL import)',
      code: 'import "https://example.com/evil.js";',
      expectedRule: 'static-import',
    },
    {
      name: 'static-import (external https URL re-export)',
      code: 'export { a } from "https://example.com/evil.js";',
      expectedRule: 'static-import',
    },
    {
      name: 'static-import (bare package import)',
      code: 'import React from "react"; export { React };',
      expectedRule: 'static-import',
    },
    {
      name: 'static-import (bare package re-export)',
      code: 'export * from "lodash";',
      expectedRule: 'static-import',
    },
    {
      name: 'static-import (escaping dist-xm-ui)',
      code: 'import "../../outside.js";',
      expectedRule: 'static-import',
    },
    {
      name: 'static-import (nonexistent local relative import)',
      code: 'import "./missing.js";',
      expectedRule: 'static-import',
    },
    {
      name: 'static-import (nonexistent local relative re-export)',
      code: 'export { x } from "./missing.js";',
      expectedRule: 'static-import',
    },
    {
      name: 'forbidden-heic-to',
      code: 'export const h = "heic-to/csp";',
      expectedRule: 'forbidden-heic-to',
    },
    {
      name: 'local-api-channels',
      code: 'export const endpoint = "/api/channels";',
      expectedRule: 'local-api-channels',
    },
    {
      name: 'local-api-network',
      code: 'export const endpoint = "/api/network?url=";',
      expectedRule: 'local-api-network',
    },
    {
      name: 'local-api-plugins',
      code: 'export const endpoint = "/api/plugins";',
      expectedRule: 'local-api-plugins',
    },
    {
      name: 'local-http-adapter-path',
      code: 'export const leak = "services/channels/http";',
      expectedRule: 'local-http-adapter-path',
    },
  ]

  for (const item of cases) {
    const hits = scanJsAst(item.code, 'assets/main.js', knownFiles)
    assert.ok(
      hits.some((line) => line.includes(item.expectedRule)),
      `case "${item.name}" expected rule "${item.expectedRule}", got ${JSON.stringify(hits)}`,
    )
  }
})

test('scanJsAst allows static relative import/export/chunk inside dist-xm-ui, regex grammars, and .import methods', async () => {
  const { scanJsAst } = await loadBuildMod()
  const knownFiles = new Set(['assets/main.js', 'assets/chunk-ok.js', 'bootstrap.js'])
  const cleanCode = [
    'import "./chunk-ok.js";',
    'export { v } from "../bootstrap.js";',
    'const shikiPattern = /Function(Abstract)?|import(?=\\\\s)/g;',
    'class Store { import(file, signal) { return [file, signal, AsyncResource.runInAsyncScope]; } }',
    'export async function boot() { return [import("./chunk-ok.js"), import("../bootstrap.js"), new Store(), shikiPattern]; }',
  ].join('\n')

  const hits = scanJsAst(cleanCode, 'assets/main.js', knownFiles)
  assert.deepEqual(hits, [])
})

test('scanJsAst and publishValidatedOutput fail when parseDiagnostics is missing and .gitignore ignores staging dirs', async () => {
  const { scanJsAst, publishValidatedOutput } = await loadBuildMod()
  const ts = require('typescript')
  const makeSfWithoutDiagnostics = (...args) => {
    const sf = ts.createSourceFile(...args)
    return new Proxy(sf, {
      get(target, prop, receiver) {
        if (prop === 'parseDiagnostics') return undefined
        return Reflect.get(target, prop, receiver)
      },
    })
  }

  const hits = scanJsAst('export const x = 1;', 'assets/main.js', new Set(['assets/main.js']), {
    createSourceFile: makeSfWithoutDiagnostics,
  })
  assert.ok(
    hits.some((line) => line.includes('js-parse-diagnostics-missing')),
    `expected missing parseDiagnostics failure, got ${JSON.stringify(hits)}`,
  )

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-missing-diag-'))
  const targetOut = path.join(sandbox, 'dist-xm-ui')
  try {
    assert.throws(
      () =>
        publishValidatedOutput({
          parentDir: sandbox,
          outDir: targetOut,
          scanOptions: { createSourceFile: makeSfWithoutDiagnostics },
          buildToDir: (stagingDir) => {
            fs.mkdirSync(path.join(stagingDir, 'assets'), { recursive: true })
            fs.writeFileSync(path.join(stagingDir, 'index.html'), '<!doctype html><html></html>')
            fs.writeFileSync(path.join(stagingDir, 'assets', 'app.js'), 'export const x = 1;')
          },
        }),
      /js-parse-diagnostics-missing/,
    )
    assert.equal(fs.existsSync(targetOut), false)
    assert.deepEqual(fs.readdirSync(sandbox), [])
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }

  const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8')
  assert.match(gitignore, /^vendor\/infinite-canvas\/\.dist-xm-ui\.staging-\*\/$/m)
  execFileSync('git', ['check-ignore', '-q', 'vendor/infinite-canvas/.dist-xm-ui.staging-interrupted/index.html'], {
    cwd: repoRoot,
    stdio: 'pipe',
  })
})

test('scanBuildOutputDir checks .cjs, HTML inline <script>, .svg, and extensionless text artifacts', async () => {
  const { scanBuildOutputDir } = await loadBuildMod()

  function withFixtureDir(writer, callback) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-scan-nonjs-'))
    try {
      fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>')
      fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'export const ok = 1;')
      writer(dir)
      callback(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  withFixtureDir(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'assets', 'bad.cjs'), 'module.exports = (0, eval)("1");')
    },
    (dir) => {
      assert.throws(() => scanBuildOutputDir(dir), /assets\/bad\.cjs.*dynamic-eval/)
    },
  )

  withFixtureDir(
    (dir) => {
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<!doctype html><html><script type="module">await import(window.__evil)</script></html>',
      )
    },
    (dir) => {
      assert.throws(() => scanBuildOutputDir(dir), /index\.html\.inline-script-1\.js.*dynamic-import/)
    },
  )

  withFixtureDir(
    (dir) => {
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<!doctype html><html><script src="https://evil.example/a.js"></script></html>',
      )
    },
    (dir) => {
      assert.throws(() => scanBuildOutputDir(dir), /html-unsafe-script-src/)
    },
  )

  withFixtureDir(
    (dir) => {
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<!doctype html><html><script type="text/javascript; charset=utf-8">eval("1")</script></html>',
      )
    },
    (dir) => {
      assert.throws(() => scanBuildOutputDir(dir), /index\.html\.inline-script-1\.js.*dynamic-eval/)
    },
  )

  withFixtureDir(
    (dir) => {
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<!doctype html><html><script type="application/custom">eval("1")</script></html>',
      )
    },
    (dir) => {
      assert.throws(() => scanBuildOutputDir(dir), /index\.html:.*dynamic-eval/)
    },
  )

  withFixtureDir(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'assets', 'icon.svg'), '<svg><script>alert(1)</script></svg>')
    },
    (dir) => {
      assert.throws(() => scanBuildOutputDir(dir), /assets\/icon\.svg.*svg-inline-script/)
    },
  )

  withFixtureDir(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'assets', 'NOTES'), 'eval("smuggled")')
    },
    (dir) => {
      assert.throws(() => scanBuildOutputDir(dir), /assets\/NOTES.*dynamic-eval/)
    },
  )
})

test('publishValidatedOutput atomically replaces dist-xm-ui on pass and deletes both staging and stale dist-xm-ui on failure', async () => {
  const { publishValidatedOutput } = await loadBuildMod()
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-atomic-publish-'))
  const targetOut = path.join(sandbox, 'dist-xm-ui')

  try {
    const entries = publishValidatedOutput({
      parentDir: sandbox,
      outDir: targetOut,
      buildToDir: (stagingDir) => {
        fs.mkdirSync(path.join(stagingDir, 'assets'), { recursive: true })
        fs.writeFileSync(
          path.join(stagingDir, 'index.html'),
          '<!doctype html><html><script type="module" src="/assets/app.js"></script></html>',
        )
        fs.writeFileSync(
          path.join(stagingDir, 'assets', 'app.js'),
          'export async function load() { return import("./chunk.js"); }',
        )
        fs.writeFileSync(path.join(stagingDir, 'assets', 'chunk.js'), 'export const v = 1;')
      },
    })

    assert.equal(entries.length, 3)
    assert.equal(fs.existsSync(path.join(targetOut, 'xm-ui-manifest.json')), true)
    assert.equal(
      fs.readdirSync(sandbox).some((name) => name.startsWith('.dist-xm-ui.staging-')),
      false,
    )

    // Pre-existing valid targetOut MUST ALSO be destroyed if a subsequent validation fails
    assert.throws(
      () =>
        publishValidatedOutput({
          parentDir: sandbox,
          outDir: targetOut,
          buildToDir: (stagingDir) => {
            fs.mkdirSync(path.join(stagingDir, 'assets'), { recursive: true })
            fs.writeFileSync(path.join(stagingDir, 'index.html'), '<!doctype html><html></html>')
            fs.writeFileSync(path.join(stagingDir, 'assets', 'bad.js'), 'export const fn = new Function("return 1");')
          },
        }),
      /dynamic-new-Function/,
    )

    assert.equal(fs.existsSync(targetOut), false)
    assert.deepEqual(fs.readdirSync(sandbox), [])
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})
