const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const projectRoot = path.resolve(__dirname, '..')
const forbidden = [
  /Authorization\s*:/i,
  /Bearer\s+\$\{/i,
  /\.apiKey\b/i,
  /\bgetAuthToken\b/i,
  /\bgetAccessToken\b/i,
  /\bgetRefreshToken\b/i,
]

function sourceFiles(directory) {
  const result = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name)
    if (entry.isDirectory()) result.push(...sourceFiles(candidate))
    else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) result.push(candidate)
  }
  return result
}

// canvas-v2/shared/ comes with the xingmang-canvas kernel (#1393) and is
// canvas renderer source like canvas-v2/src/.
const sourceRoots = ['src', 'shared']
  .map((name) => path.join(projectRoot, 'canvas-v2', name))
  .concat(path.join(projectRoot, 'src/renderer-v2/features/video-studio/canvas-timeline'))
  .filter((root) => fs.existsSync(root))

test('keeps the canvas renderer source free of credential-bearing request paths', () => {
  const files = sourceRoots.flatMap((root) => sourceFiles(root))
  assert.ok(files.some(file => file.startsWith(path.join(projectRoot, 'canvas-v2', 'src') + path.sep)), 'canvas-v2/src must contain source files')
  assert.ok(files.some(file => file.endsWith(path.join('canvas-timeline', 'codecs.ts'))), 'the desktop timeline adapter must be scanned')
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    for (const pattern of forbidden) assert.doesNotMatch(content, pattern, `${path.relative(projectRoot, file)} violates the renderer boundary`)
  }
})

// The main window's AI pages follow the same rule as the canvas (I15): every
// relay request, and the key it carries, stays in the main process. The video
// studio also runs a third-party muxer in a worker thread, so a page or worker
// that grows its own credential-bearing request must fail here, not in review.
test('keeps the main window video studio and chat pages free of credential-bearing request paths', () => {
  const directories = ['video-studio', 'chat'].map((name) => path.join(projectRoot, 'src', 'renderer-v2', 'features', name))
  const files = directories.flatMap((directory) => sourceFiles(directory))
  assert.ok(files.some((file) => file.endsWith('compose-worker.ts')), 'the video studio worker must be scanned')
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    for (const pattern of forbidden) assert.doesNotMatch(content, pattern, `${path.relative(projectRoot, file)} violates the renderer boundary`)
  }
})

// CI sets this after building, so a missing build fails instead of skipping.
const distRequired = process.env.XINGMANG_REQUIRE_CANVAS_DIST === '1'

test('keeps the built canvas renderer free of credential-bearing request paths', { skip: !distRequired && !fs.existsSync(path.join(projectRoot, 'dist-canvas')) }, () => {
  const files = sourceFiles(path.join(projectRoot, 'dist-canvas'))
  assert.ok(files.length > 0, 'dist-canvas must contain executable assets')
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    for (const pattern of forbidden) assert.doesNotMatch(content, pattern, `${path.relative(projectRoot, file)} violates the renderer boundary`)
  }
})

test('only the v2 timeline host can resolve the fixed desktop codec loader', async () => {
  const { loadConfigFromFile } = await import('vite')
  const root = path.join(projectRoot, 'canvas-v2')
  const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'), root, 'silent')
  const plugin = config.plugins.find((p) => p.name === 'xingmang-canvas-v2-tokens')
  const host = path.join(root, 'src/components/timeline/CanvasTimelineDockHost.tsx')
  const loader = path.join(projectRoot, 'src/renderer-v2/features/video-studio/canvas-timeline/load.ts')
  const specifier = '../../timeline/composition-binding'
  const previous = process.env.XINGMANG_RENDERER
  try {
    process.env.XINGMANG_RENDERER = 'v2'
    assert.equal(plugin.resolveId(specifier, host), loader)
    assert.equal(plugin.resolveId(specifier, host.replaceAll('/', '\\')), loader)
    assert.equal(plugin.resolveId(specifier, host + '?raw'), undefined)
    assert.equal(plugin.resolveId(specifier, path.join(root, 'src/main.tsx')), undefined)
    assert.equal(plugin.resolveId(specifier + '?raw', host), undefined)
    process.env.XINGMANG_RENDERER = 'legacy'
    assert.equal(plugin.resolveId(specifier, host), undefined)
  } finally {
    if (previous === undefined) delete process.env.XINGMANG_RENDERER
    else process.env.XINGMANG_RENDERER = previous
  }

  // Check against the actual synced interface as soon as the kernel provides the slot.
  // A virtual consumer keeps the synchronized tree untouched and old tags buildable.
  const hasBinding = fs.existsSync(path.join(root, 'src/timeline/composition-binding.ts'))
  if (distRequired && previous === 'v2') {
    const marker = fs.lstatSync(path.join(projectRoot, 'dist-canvas/desktop-timeline-v1'), { throwIfNoEntry: false })
    assert.equal(marker?.isFile() === true && marker.size === 0, hasBinding, 'desktop timeline build signal')
  }
  if (!hasBinding) return
  const ts = require('typescript')
  const options = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true, strict: true, skipLibCheck: true, jsx: ts.JsxEmit.ReactJSX, types: [],
  }
  const consumer = path.join(projectRoot, 'canvas-timeline-contract.ts')
  const compiler = ts.createCompilerHost(options)
  const read = compiler.readFile
  compiler.readFile = (file) => path.resolve(file) === consumer ? [
    "import type { LoadTimelineCodecs } from './canvas-v2/src/timeline/composition-codecs'",
    "import { loadTimelineCodecs } from './src/renderer-v2/features/video-studio/canvas-timeline/load'",
    'const check: LoadTimelineCodecs = loadTimelineCodecs',
  ].join('\n') : read(file)
  const program = ts.createProgram([consumer], options, compiler)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, compiler))
})
