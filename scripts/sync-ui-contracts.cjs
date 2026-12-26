// 主进程的产物只收 electron/ 下面的源码，引不了 xingmang/core。这里把界面契约原样抄一份到
// electron/ui-bridge/core/，各领域就不用各自手抄类型。改完 xingmang/core 的契约，跑一次：
//   node scripts/sync-ui-contracts.cjs
// electron/ui-bridge/core.test.ts 逐份核对，忘了跑会红。
const fs = require('node:fs')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..')
const sourceDirectory = path.join(repoRoot, 'xingmang', 'core')
const targetDirectory = path.join(repoRoot, 'electron', 'ui-bridge', 'core')

function isContractFile(name) {
  return name === 'common.ts' || name.endsWith('-contract.ts')
}

function buildContractCopy(name, source) {
  return `// 不要改这里。这一份抄自 xingmang/core/${name}，改那一份，再跑 node scripts/sync-ui-contracts.cjs\n${source.replaceAll('\r\n', '\n')}`
}

function readContractCopies() {
  return new Map(fs.readdirSync(sourceDirectory).filter(isContractFile).sort().map((name) => (
    [name, buildContractCopy(name, fs.readFileSync(path.join(sourceDirectory, name), 'utf8'))]
  )))
}

function syncContracts() {
  const copies = readContractCopies()
  fs.mkdirSync(targetDirectory, { recursive: true })
  for (const name of fs.readdirSync(targetDirectory)) {
    if (!copies.has(name)) fs.rmSync(path.join(targetDirectory, name))
  }
  for (const [name, content] of copies) fs.writeFileSync(path.join(targetDirectory, name), content)
  return [...copies.keys()]
}

module.exports = { readContractCopies, targetDirectory }

if (require.main === module) console.log(`已抄 ${syncContracts().length} 份契约到 electron/ui-bridge/core/`)
