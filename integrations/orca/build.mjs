// Builds just the first-party service view and its main-process adapter. This cannot start the app.
import { build } from 'esbuild'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const source = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(source, '../..')
const live = process.argv.includes('--services')
const history = process.argv.includes('--history')
if (process.argv.slice(2).some((flag) => !['--services', '--history'].includes(flag)) || (history && !live)) {
  throw new Error('构建参数不正确。')
}
const flavor = live ? (history ? 'api' : 'xm') : 'preview'
const out = path.join(root, '.cache', 'orca-' + flavor, 'xingmang')
const panel = path.join(out, 'panel')
await mkdir(panel, { recursive: true })
await copyFile(path.join(source, 'panel/index.html'), path.join(panel, 'index.html'))
await copyFile(path.join(source, 'upstream/ORCA-LICENSE.txt'), path.join(out, 'ORCA-LICENSE.txt'))

let hash = ''
if (live && process.platform === 'win32' && process.env.XM_ORCA_PROBE) {
  const input = process.env.XM_ORCA_PROBE
  const stat = await lstat(input)
  if (!path.isAbsolute(input) || path.basename(input) !== 'xm-msix-probe.exe'
      || !stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('请指定已构建的版本检测程序。')
  const binary = await readFile(input)
  if (binary[0] !== 0x4d || binary[1] !== 0x5a) throw new Error('版本检测程序的格式不正确。')
  hash = createHash('sha256').update(binary).digest('hex')
  await mkdir(path.join(out, 'native'), { recursive: true })
  await writeFile(path.join(out, 'native/xm-msix-probe.exe'), binary)
}

const common = {
  absWorkingDir: root,
  bundle: true,
  metafile: true,
  target: 'es2022',
  legalComments: 'eof',
  charset: 'utf8',
  define: {
    __XM_LIVE__: JSON.stringify(live),
    __XM_SITE__: JSON.stringify(history ? 'api' : 'xm'),
    __XM_PROBE_HASH__: JSON.stringify(hash),
    __XM_APP_ROOT__: JSON.stringify(live ? root : ''),
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'warning',
  tsconfig: path.join(source, 'tsconfig.json'),
}
async function bundle(entry, target, options) {
  const result = await build({
    ...common, entryPoints: [path.join(source, entry)], outfile: path.join(out, target), ...options,
  })
  return Object.keys(result.metafile.inputs).map((name) => name.replaceAll('\\', '/'))
}

const renderer = await bundle(live ? 'panel/live.ts' : 'preview/main.ts', 'panel/panel.js', {
  platform: 'browser', format: 'iife', minify: true, jsx: 'automatic',
  loader: { '.svg': 'dataurl', '.png': 'dataurl', '.woff2': 'dataurl' },
  plugins: [{
    name: 'isolated-panel-styles',
    setup(b) {
      b.onLoad({ filter: /[\\/]src[\\/]renderer-v2[\\/].*\.css$/ }, () => ({ contents: '', loader: 'css' }))
    },
  }],
})
const host = await bundle('host/entry.ts', 'host.cjs', {
  platform: 'node', format: 'cjs', external: ['electron', 'original-fs'],
  // The UMD factory shadows require, leaving ./impl/* to resolve beside host.cjs at runtime.
  alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
})
if (host.some((name) => name.includes('jsonc-parser/lib/umd/'))) {
  throw new Error('星芒工作台未能完整打包配置解析器。')
}
if (live) {
  if (renderer.some((name) => name.includes('/preview/'))) throw new Error('业务包不能包含离线账号。')
  await bundle('host/panel-preload.ts', 'panel-preload.cjs', {
    platform: 'browser', format: 'cjs', external: ['electron'],
  })
  if (!history) {
    // The Windows development launcher runs under Node before Electron starts.
    // Keep its file guards outside the service tree copied into the desktop app.
    await build({
      absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
      outfile: path.join(out, '..', 'launcher-helpers.cjs'),
      stdin: {
        resolveDir: root,
        contents: `
          export { resolveWindowsMachinePaths } from './electron/windows-machine-paths'
          export {
            readSafeUtf8FileSync, assertSafeDataFile, assertNoReparseComponents,
            ensureSafeDataDirectory, appendSafeUtf8FileSync, writeAtomicSafeUtf8File,
          } from './electron/safe-local-data'
        `,
      },
    })
  }
} else if (host.some((name) => name.includes('/host/services') || name.startsWith('electron/new-api-client'))) {
  throw new Error('离线预览不得加载真实服务。')
}
if (renderer.some((name) => name.includes('/host/') || name.startsWith('electron/new-api-client.'))) {
  throw new Error('服务实现不能进入渲染进程。')
}
await writeFile(path.join(out, 'mode.json'), JSON.stringify({ flavor, hasVersionProbe: Boolean(hash) }) + '\n')
console.log('星芒组件构建完成', flavor, '·', out)
