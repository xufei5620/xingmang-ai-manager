import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..', '..')
const args = process.argv.slice(2)

let onlyProvider = null
let skipBuild = false
const passthroughArgs = []

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--skip-build') {
    skipBuild = true
  } else if (arg === '--only') {
    const next = args[i + 1]
    if (!next || next.startsWith('-')) {
      console.error('[real-check] --only requires one of: codex | claude | deepseek')
      process.exit(2)
    }
    onlyProvider = next.trim().toLowerCase()
    i += 1
  } else if (arg.startsWith('--only=')) {
    onlyProvider = arg.slice('--only='.length).trim().toLowerCase()
  } else {
    passthroughArgs.push(arg)
  }
}

const KNOWN_PROVIDERS = ['codex', 'claude', 'deepseek']
if (onlyProvider !== null && !KNOWN_PROVIDERS.includes(onlyProvider)) {
  console.error(`[real-check] Unknown provider for --only: ${onlyProvider}`)
  process.exit(2)
}

if (!skipBuild) {
  const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!fs.existsSync(tscBin)) {
    console.error(`[real-check] TypeScript compiler not found at ${tscBin}`)
    process.exit(1)
  }
  console.log('[real-check] Compiling electron runtime via tsc -p tsconfig.electron.json ...')
  const buildRes = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.electron.json'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: false,
  })
  if (buildRes.status !== 0) {
    console.error(`[real-check] Build failed with exit code ${String(buildRes.status)}`)
    process.exit(buildRes.status ?? 1)
  }
}

const targets = onlyProvider ? [onlyProvider] : KNOWN_PROVIDERS
const runnableScripts = []

for (const provider of targets) {
  const candidate = path.join(scriptDir, `${provider}-real-check.mjs`)
  if (fs.existsSync(candidate)) {
    runnableScripts.push({ provider, candidate })
  } else if (onlyProvider !== null) {
    console.error(`[real-check] Requested check script not found: ${candidate}`)
    process.exit(1)
  }
}

if (runnableScripts.length === 0) {
  console.error('[real-check] No provider real-check scripts found.')
  process.exit(1)
}

let allPassed = true
for (const { provider, candidate } of runnableScripts) {
  console.log(`\n[real-check] === Running ${provider}-real-check.mjs ===`)
  const startedAt = Date.now()
  const res = spawnSync(process.execPath, [candidate, ...passthroughArgs], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: false,
  })
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1)
  if (res.status !== 0) {
    allPassed = false
    console.error(`[real-check] FAIL: ${provider} exited with ${String(res.status)} after ${elapsedSec}s`)
  } else {
    console.log(`[real-check] PASS: ${provider} finished cleanly in ${elapsedSec}s`)
  }
}

process.exit(allPassed ? 0 : 1)
