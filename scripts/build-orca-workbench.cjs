const { execFileSync } = require('node:child_process')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..')
const orcaDir = path.join(repoRoot, 'vendor', 'orca')
const buildScript = path.join(orcaDir, 'config', 'xm', 'build-xm-workbench.mjs')

if (require.main === module) {
  execFileSync(process.execPath, [buildScript], {
    cwd: orcaDir,
    stdio: 'inherit',
  })
}

module.exports = {
  buildScript,
  orcaDir,
}
