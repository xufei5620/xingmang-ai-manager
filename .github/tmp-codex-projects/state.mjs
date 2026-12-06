// 临时：只读 Codex 桌面端全局状态里跟项目、账号分存有关的键，核完就删
import fs from 'node:fs'
import path from 'node:path'
const [home, label] = process.argv.slice(2)
const jsonPath = path.join(home, '.codex-global-state.json')
const sqlitePath = path.join(home, '.codex-global-state.sqlite')
console.log(`STATE ${label} json=${fs.existsSync(jsonPath)} sqlite=${fs.existsSync(sqlitePath)} files=${fs.readdirSync(home).join(',')}`)
function names(projects) {
  if (!projects || typeof projects !== 'object') return projects
  return Object.entries(projects).map(([id, p]) => `${id.slice(0, 18)}:${p?.name}:${(p?.rootPaths ?? []).join(';')}`)
}
function summarize(state, where) {
  const keys = Object.keys(state)
  console.log(`  [${where}] keys(${keys.length}): ${keys.join(', ')}`)
  console.log(`  [${where}] owner=${JSON.stringify(state['electron-renderer-content-owner'])}`)
  console.log(`  [${where}] local-projects=${JSON.stringify(names(state['local-projects']))}`)
  console.log(`  [${where}] project-order=${JSON.stringify(state['project-order'])}`)
  console.log(`  [${where}] selected-project=${JSON.stringify(state['selected-project'])}`)
  for (const k of ['electron-saved-workspace-roots', 'active-workspace-roots', 'electron-workspace-root-labels', 'app-server-projects-migration-by-host', 'app-server-project-id-by-legacy-project-id-by-host']) {
    if (k in state) console.log(`  [${where}] ${k}=${JSON.stringify(state[k]).slice(0, 300)}`)
  }
  for (const k of keys.filter((k) => k.startsWith('electron-owner-value:') || k.startsWith('electron-account-remote-preference:'))) {
    console.log(`  [${where}] ${k}=${JSON.stringify(state[k]).slice(0, 300)}`)
  }
  for (const k of keys.filter((k) => k.startsWith('electron-owner-atoms:'))) {
    console.log(`  [${where}] ${k} atoms=${Object.keys(state[k] ?? {}).join(',')}`)
  }
  const atoms = state['electron-persisted-atom-state']
  if (atoms) console.log(`  [${where}] persisted-atoms=${Object.keys(atoms).join(',')}`)
  const container = state['electron-account-renderer-state-v1']
  if (container) {
    console.log(`  [${where}] container.owner=${JSON.stringify(container.owner)}`)
    for (const [owner, scope] of Object.entries(container.inactive ?? {})) {
      console.log(`  [${where}] container.inactive[${owner.slice(0, 16)}] local-projects=${JSON.stringify(names(scope?.globals?.['local-projects']))} globals=${Object.keys(scope?.globals ?? {}).join(',')}`)
    }
  }
}
if (fs.existsSync(jsonPath)) {
  try { summarize(JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^﻿/, '')), 'json') } catch (e) { console.log(`  json error ${e.message}`) }
}
if (fs.existsSync(sqlitePath)) {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(sqlitePath, { readOnly: true })
    const tables = db.prepare("select name, sql from sqlite_master where type='table'").all()
    for (const t of tables) console.log(`  [sqlite] table ${t.name}: ${t.sql}`)
    for (const t of tables) {
      const cols = db.prepare(`pragma table_info("${t.name}")`).all().map((c) => c.name)
      const rows = db.prepare(`select * from "${t.name}"`).all()
      console.log(`  [sqlite] ${t.name} rows=${rows.length} cols=${cols.join(',')}`)
      const scopes = [...new Set(rows.map((r) => r.scope))]
      console.log(`  [sqlite] scopes=${JSON.stringify(scopes)}`)
      const keyCol = cols.find((c) => /key/i.test(c)) ?? cols[0]
      const valCol = cols.find((c) => /value/i.test(c))
      if (keyCol && valCol) {
        const state = {}
        for (const r of rows) {
          let v = r[valCol]
          if (typeof v === 'string') { try { v = JSON.parse(v) } catch {} }
          else if (v instanceof Uint8Array) { try { v = JSON.parse(Buffer.from(v).toString('utf8')) } catch { v = `<bytes ${v.length}>` } }
          state[r[keyCol]] = v
        }
        summarize(state, `sqlite:${t.name}`)
      }
    }
    db.close()
  } catch (e) { console.log(`  sqlite error ${e.message}`) }
}

const appDb = path.join(home, 'state_5.sqlite')
if (fs.existsSync(appDb)) {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(`file:${appDb.replace(/\\/g, '/')}?mode=ro`, { readOnly: true })
    const tables = db.prepare("select name from sqlite_master where type='table'").all().map((t) => t.name)
    console.log(`  [state_5] tables=${tables.join(',')}`)
    for (const t of tables.filter((t) => /project/i.test(t))) {
      const rows = db.prepare(`select * from "${t}" limit 20`).all()
      console.log(`  [state_5] ${t} rows=${rows.length} ${JSON.stringify(rows).slice(0, 800)}`)
    }
    db.close()
  } catch (e) { console.log(`  state_5 error ${e.message}`) }
}
