// 临时：把项目挪进旧版（26.1103 那种）按账号分存的容器，模拟当时登过 ChatGPT、后来改用密钥的老客户，核完就删
import fs from 'node:fs'
import path from 'node:path'
const [home] = process.argv.slice(2)
const fake = 'a'.repeat(64)
const moved = ['local-projects', 'project-order', 'pinned-project-ids', 'thread-project-assignments']
function build(get) {
  const globals = {}
  for (const k of moved) { const v = get(k); if (v !== undefined) globals[k] = v }
  return { owner: null, inactive: { [fake]: { globals, atoms: {} } } }
}
const jsonPath = path.join(home, '.codex-global-state.json')
if (fs.existsSync(jsonPath)) {
  const state = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, ''))
  const container = build((k) => state[k])
  for (const k of [...moved, 'electron-renderer-content-owner']) delete state[k]
  for (const k of Object.keys(state)) if (k.startsWith('electron-owner-value:') || k.startsWith('electron-owner-atoms:')) delete state[k]
  state['electron-account-renderer-state-v1'] = container
  fs.writeFileSync(jsonPath, JSON.stringify(state, null, 2))
  console.log(`LEGACY json projects=${Object.keys(container.inactive[fake].globals['local-projects'] ?? {}).length}`)
}
const sqlitePath = path.join(home, '.codex-global-state.sqlite')
if (fs.existsSync(sqlitePath)) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(sqlitePath)
  const read = db.prepare("select value from settings where scope = 'global' and key = ?")
  const container = build((k) => { const r = read.get(k); return r ? JSON.parse(r.value) : undefined })
  const del = db.prepare("delete from settings where scope = 'global' and key = ?")
  for (const k of [...moved, 'electron-renderer-content-owner']) del.run(k)
  db.exec("delete from settings where key like 'electron-owner-value:%' or key like 'electron-owner-atoms:%' or scope like 'electron-owner-atoms:%'")
  db.prepare("insert or replace into settings (scope, key, value) values ('global', 'electron-account-renderer-state-v1', ?)").run(JSON.stringify(container))
  db.close()
  console.log(`LEGACY sqlite projects=${Object.keys(container.inactive[fake].globals['local-projects'] ?? {}).length}`)
}
