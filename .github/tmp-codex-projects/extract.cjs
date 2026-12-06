// 临时：只解出 Codex 主进程代码，核完就删
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const asar = require(path.resolve(process.argv[4], 'node_modules/@electron/asar'))

const archive = process.argv[2]
const out = process.argv[3]
const files = asar.listPackage(archive, { isPack: false })
let count = 0
for (const name of files) {
  const rel = name.replace(/^[\\/]+/, '')
  if (!(rel.startsWith('.vite') || rel === 'package.json')) continue
  let content
  try {
    content = asar.extractFile(archive, rel)
  } catch {
    continue
  }
  const target = path.join(out, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  count += 1
}
console.log(`extracted ${count} files`)
