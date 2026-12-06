// 临时：把项目挪进旧版（26.1103 那种）按账号分存的容器，模拟登过 ChatGPT 的老客户，核完就删
import fs from 'node:fs'
import path from 'node:path'
const [home] = process.argv.slice(2)
const file = path.join(home, '.codex-global-state.json')
const state = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
const moved = ['local-projects', 'project-order', 'selected-project', 'electron-saved-workspace-roots', 'active-workspace-roots', 'electron-workspace-root-labels', 'thread-project-assignments', 'pinned-project-ids']
const globals = {}
for (const k of moved) if (k in state) { globals[k] = state[k]; delete state[k] }
for (const k of Object.keys(state)) if (k.startsWith('electron-owner-value:') || k.startsWith('electron-owner-atoms:')) delete state[k]
delete state['electron-renderer-content-owner']
const fakeOwner = 'a'.repeat(64)
state['electron-account-renderer-state-v1'] = { owner: null, inactive: { [fakeOwner]: { globals, atoms: {} } } }
fs.writeFileSync(file, JSON.stringify(state, null, 2))
console.log(`LEGACY seeded moved=${Object.keys(globals).join(',')}`)
