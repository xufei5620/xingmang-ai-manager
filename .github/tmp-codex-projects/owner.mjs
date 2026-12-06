// 临时：把状态里「未登录」那份改成某个 ChatGPT 账号名下的，模拟登过 ChatGPT 的老客户（只在临时机器上），核完就删
import fs from 'node:fs'
import path from 'node:path'
const [home] = process.argv.slice(2)
const fake = 'b'.repeat(64)
const jsonPath = path.join(home, '.codex-global-state.json')
if (fs.existsSync(jsonPath)) {
  const state = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, ''))
  const next = {}
  for (const [k, v] of Object.entries(state)) next[k.endsWith(':signed-out') ? k.slice(0, -'signed-out'.length) + fake : k] = v
  if (next['electron-renderer-content-owner'] === 'signed-out') next['electron-renderer-content-owner'] = fake
  fs.writeFileSync(jsonPath, JSON.stringify(next, null, 2))
  console.log('OWNER json rewritten')
}
const sqlitePath = path.join(home, '.codex-global-state.sqlite')
if (fs.existsSync(sqlitePath)) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(sqlitePath)
  const rows = db.prepare("select scope, key, value from settings where key like '%:signed-out' or key = 'electron-renderer-content-owner' or scope like '%signed-out%'").all()
  for (const r of rows) console.log(`OWNER row scope=${r.scope} key=${r.key} value=${String(r.value).slice(0, 80)}`)
  db.exec(`update settings set key = substr(key, 1, length(key) - length('signed-out')) || '${fake}' where key like '%:signed-out'`)
  db.exec(`update settings set scope = replace(scope, 'signed-out', '${fake}') where scope like '%signed-out%'`)
  db.exec(`update settings set value = '"${fake}"' where key = 'electron-renderer-content-owner' and value = '"signed-out"'`)
  db.close()
  console.log('OWNER sqlite rewritten')
}
