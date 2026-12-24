// Local offline component harness. Never loads a --services build or a real profile.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../..')
const smoke = process.argv[2] === '--smoke'
if (process.argv.length !== (smoke ? 3 : 2)) throw new Error('Only --smoke is supported.')
const cache = path.join(root, '.cache')
const manifest = JSON.parse(await readFile(path.join(cache, 'orca-preview/xingmang/mode.json'), 'utf8'))
if (manifest.flavor !== 'preview' || manifest.hasVersionProbe !== false) throw new Error('请选择离线演示构建。')
const runs = path.join(cache, 'orca-offline')
await mkdir(runs, { recursive: true })
const user = await mkdtemp(path.join(runs, 'run-'))
const env = { ORCA_BACKGROUND_LAUNCH: '1', DO_NOT_TRACK: '1' }
for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'LANG', 'LC_ALL',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY']) {
  if (process.env[key]) env[key] = process.env[key]
}
for (const [key, dir] of Object.entries({ USERPROFILE: '.', HOME: '.', APPDATA: 'roaming', LOCALAPPDATA: 'local',
  TMP: 'tmp', TEMP: 'tmp', TMPDIR: 'tmp', XDG_CACHE_HOME: 'cache', XDG_CONFIG_HOME: 'config' })) {
  env[key] = path.join(user, dir)
  await mkdir(env[key], { recursive: true })
}
const binary = createRequire(import.meta.url)('electron')
if (!path.isAbsolute(binary)) throw new Error('需要本仓的 Electron。')
const child = spawn(binary, [path.join(here, 'window.cjs'), ...(smoke ? ['--smoke'] : [])], {
  cwd: root, env, stdio: 'inherit', windowsHide: smoke, shell: false,
})
child.once('error', () => { console.error('无法启动本仓的 Electron。'); process.exitCode = 1 })
child.once('exit', (code) => { process.exitCode = code ?? 1 })
