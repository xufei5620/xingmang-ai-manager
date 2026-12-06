// 临时：核 Codex 桌面端按账号分存项目的代码，核完就删
'use strict'
const fs = require('node:fs')
const path = require('node:path')

const root = process.argv[2]
const keywords = (process.argv[3] || '').split(',').filter(Boolean)
const before = Number(process.argv[4] || 1500)
const after = Number(process.argv[5] || 2500)
const maxHits = Number(process.argv[6] || 6)

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      walk(full, out)
    } else if (/\.(c|m)?js$/.test(entry.name)) out.push(full)
  }
  return out
}

const files = walk(root, [])
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  const counts = keywords.map((k) => `${k}=${text.split(k).length - 1}`).join(' ')
  if (keywords.some((k) => text.includes(k))) console.log(`FILE ${path.relative(root, file)} size=${text.length} ${counts}`)
}
for (const keyword of keywords) {
  console.log(`\n######## KEYWORD ${keyword}`)
  let hits = 0
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    let index = text.indexOf(keyword)
    let lastEnd = -1
    while (index !== -1 && hits < maxHits) {
      if (index > lastEnd) {
        const start = Math.max(0, index - before)
        const end = Math.min(text.length, index + after)
        console.log(`\n==== ${path.relative(root, file)} @${index} [${start},${end})`)
        console.log(text.slice(start, end))
        lastEnd = end
        hits += 1
      }
      index = text.indexOf(keyword, index + keyword.length)
    }
  }
}
