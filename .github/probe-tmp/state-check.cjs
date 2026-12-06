// 临时探测：Codex 跑过以后读它的全局状态文件，看权限选单那一项还是不是星芒修的那个样子（只打印键名和那一项）。核完就删。
const fs = require('node:fs')
const m = require('./probe-bundle.cjs')
const file = process.argv[2]
if (!fs.existsSync(file)) { console.log('[state] missing', file); process.exit(0) }
const text = fs.readFileSync(file, 'utf8')
const parsed = JSON.parse(text.replace(/^﻿/, ''))
const atoms = parsed['electron-persisted-atom-state']
console.log('[state] top keys', Object.keys(parsed).slice(0, 60).join(', '))
console.log('[state] atom keys', atoms && typeof atoms === 'object' ? Object.keys(atoms).slice(0, 80).join(', ') : String(atoms))
console.log('[state] composer-permission-mode-visibility', JSON.stringify(atoms?.['composer-permission-mode-visibility']))
const normalized = m.normalizeCodexDesktopGlobalStateText(text)
console.log('[state] xingmang needsRepair', normalized.needsRepair)
