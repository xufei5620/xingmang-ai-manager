// Run after branding.patch on the isolated Orca worktree, before electron-vite.
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const brand = fileURLToPath(new URL('../../assets/brand/v3/', import.meta.url))
if (process.argv.length !== 3) throw new Error('请指定星芒工作台源码目录。')
const root = await realpath(process.argv[2])
const resources = path.join(root, 'resources')
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const mark = path.join(root, 'src/renderer/src/components/xingmang/XingmangSymbol.tsx')
if (manifest.name !== 'orca' || manifest.version !== '1.4.316' || !(await lstat(mark)).isFile()) {
  throw new Error('请先在星芒独立工作区应用匹配版本的品牌补丁。')
}
for (const dir of [resources, path.join(resources, 'build')]) {
  if (!(await lstat(dir)).isDirectory()) throw new Error('图标目录不可用。')
}

// The only files eligible for replacement are the unmodified v1.4.316 defaults.
// Both the async window factory and the tray use these names. Keep user-selected icons intact.
const assets = [
  ['icon.png', 'app-icon.png', '6fe3a556d695b5a27b70b0f8cda0ca4767390f013895c41d365a32fa4704c4cf'],
  ['icon-dev.png', 'app-icon.png', '194c225152bf7ed76549b571900d5592ca9398c5169e44c13e9ae0b934988d02'],
  ['icon-dev-mac.png', 'app-icon.png', '3d2cd9f319487f27ee8bd145fe582eceb1de7ca76bb1c9d6c9e2ff3be850ae0f'],
  ['build/icon.png', 'app-icon.png', '33aafb29dafe2b7bee3ca71d002f1821bbe920ae45a5643c27fb9dded37c12e6'],
  ['build/icon.ico', 'favicon.ico', 'efb92be160d51e6f66cc172f98f4e53068e5fbeb5aef8d7f148c8fda7b6fd397'],
  ['build/icon.icns', 'app-icon.icns', '28539efb901bac42b497fcfe25759d4928ec836ed2c0bb56014601d27c0e3b16'],
  ['xm-light.svg', 'micro32-standard.svg', null],
  ['xm-dark.svg', 'micro32-dark.svg', null],
]
const pending = []
for (const [name, source, original] of assets) {
  const file = path.join(resources, name)
  const data = await readFile(path.join(brand, source))
  const stat = await lstat(file).catch((e) => {
    if (e.code !== 'ENOENT' || original) throw e
    return null
  })
  if (stat) {
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) {
      throw new Error('图标文件状态不符 ' + name)
    }
    const current = await readFile(file)
    if (data.equals(current)) continue
    if (!original || createHash('sha256').update(current).digest('hex') !== original) {
      throw new Error('保留已有修改，未覆盖 ' + name)
    }
  }
  pending.push({ file, data, flag: stat ? 'w' : 'wx' })
}
for (const { file, data, flag } of pending) await writeFile(file, data, { flag })
console.log('星芒图标已就绪，本次更新', pending.length, '项。')
