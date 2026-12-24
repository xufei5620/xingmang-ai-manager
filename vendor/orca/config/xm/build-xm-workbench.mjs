import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const orcaDir = path.resolve(__dirname, '..', '..')
const repoRoot = path.resolve(orcaDir, '..', '..')
const outDir = path.join(repoRoot, 'dist-orca', 'main')

const requireFromOrca = createRequire(path.join(orcaDir, 'package.json'))
const esbuild = requireFromOrca('esbuild')

function assertNoUpstreamDesktopLeak(bundlePath, label) {
  const source = fs.readFileSync(bundlePath, 'utf8')
  const forbiddenSnippets = [
    'handleOpenWorkspaceFile',
    'initAutoUpdater',
    'setupSecondInstanceLock',
    'ORCA_CLOUD_DEV_AUTH',
    'https://connector.orca.dev',
    'https://push.onorca.dev',
    'https://share.onorca.dev'
  ]
  for (const snippet of forbiddenSnippets) {
    if (source.includes(snippet)) {
      throw new Error(`${label} 包含禁止的上游桌面入口或未去云端点标记: ${snippet}`)
    }
  }
}

export async function buildXmWorkbench() {
  if (process.argv.slice(2).length > 0) {
    throw new Error('vendor/orca/config/xm/build-xm-workbench.mjs 不接受命令行参数')
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const entryPoints = {
    'xm-workbench': path.join(orcaDir, 'src', 'main', 'xm-workbench.ts'),
    'xm-backend-entry': path.join(orcaDir, 'src', 'main', 'xm-backend-entry.ts')
  }

  await esbuild.build({
    entryPoints,
    outdir: outDir,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    minify: false,
    sourcemap: false,
    legalComments: 'none',
    external: ['electron', 'node:*'],
    define: {
      __XINGMANG_ORCA_DECLOUD__: 'true'
    },
    outExtension: { '.js': '.js' },
    logLevel: 'silent'
  })

  const forbiddenIndex = path.join(outDir, 'index.js')
  if (fs.existsSync(forbiddenIndex)) {
    throw new Error('禁止在 dist-orca/main 中输出上游桌面入口 index.js')
  }

  const expectedFiles = ['xm-workbench.js', 'xm-backend-entry.js']
  const files = {}
  for (const file of expectedFiles) {
    const abs = path.join(outDir, file)
    if (!fs.existsSync(abs)) {
      throw new Error(`缺少期望的构建产物: ${abs}`)
    }
    assertNoUpstreamDesktopLeak(abs, file)
    const bytes = fs.readFileSync(abs)
    files[file] = {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
  }

  const manifest = {
    schemaVersion: 1,
    target: 'xingmang-orca-workbench',
    decloudEnforced: true,
    files
  }
  fs.writeFileSync(
    path.join(outDir, 'xm-workbench-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  )

  return { outDir, manifest }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)

if (isEntry) {
  buildXmWorkbench()
    .then((result) => {
      console.log(
        `[orca:prepare] Built dist-orca/main (${Object.keys(result.manifest.files).join(', ')})`
      )
    })
    .catch((err) => {
      console.error('[orca:prepare] Failed:', err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
