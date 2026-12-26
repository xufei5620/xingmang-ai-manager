import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { activeRelocatedFolderPolicy, setRelocatedFolderPolicy } from './relocated-folders'

export const recoveryHomeCases = ['home', 'appdata', 'short'] as const

let latestScopeId = 0

export function invalidateRecoveryHomeScope(): void {
  latestScopeId += 1
}

export async function withRecoveryHome(
  kind: typeof recoveryHomeCases[number] | 'plain',
  run: (fixture: { home: string; userData: string; realUserData: string }) => Promise<void> | void,
): Promise<'ran' | 'unsupported'> {
  if (kind === 'short' && process.platform !== 'win32') return 'unsupported'
  const scopeId = ++latestScopeId
  const previous = activeRelocatedFolderPolicy()
  const temp = fs.realpathSync.native(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temp, 'rx-'))
  try {
    const realHome = path.join(root, 'RollbackCustomerProfile')
    fs.mkdirSync(realHome)
    let home = realHome
    const link = process.platform === 'win32' ? 'junction' : 'dir'
    const relocated = path.join(root, 'Relocated')
    if (kind === 'home') {
      home = path.join(root, 'Profile')
      fs.symlinkSync(realHome, home, link)
    } else if (kind === 'appdata') {
      fs.mkdirSync(relocated)
      fs.symlinkSync(relocated, path.join(home, 'AppData'), link)
    } else if (kind === 'short') {
      // Fresh parent with only one child. Never emulate a short name with a link.
      home = path.join(root, 'ROLLBA~1')
      if (!fs.lstatSync(home, { throwIfNoEntry: false })) return 'unsupported'
      if (fs.lstatSync(home).isSymbolicLink() || fs.realpathSync.native(home) !== realHome) {
        throw new Error('Expected a real Windows short name')
      }
    }
    const realUserData = path.join(kind === 'appdata' ? relocated : path.join(realHome, 'AppData'), 'Manager')
    const userData = path.join(home, 'AppData', 'Manager')
    fs.mkdirSync(realUserData, { recursive: true })
    if (fs.realpathSync.native(userData) !== realUserData) throw new Error('Unexpected fixture location')
    setRelocatedFolderPolicy({
      homeDirectories: [home, realHome],
      acceptsTarget: (target) => target === realHome || target === relocated,
    })
    await run({ home, userData, realUserData })
    return 'ran'
  } finally {
    if (latestScopeId === scopeId) setRelocatedFolderPolicy(previous)
    if (path.dirname(root) === temp && path.basename(root).startsWith('rx-')) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
