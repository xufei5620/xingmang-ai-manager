import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

// The main process cannot import xingmang/core yet, so it has a copy. Delete
// both once the generated copy (scripts/sync-ui-contracts.cjs) is available.
function declarations(...file: string[]): string {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', ...file), 'utf8').replaceAll('\r\n', '\n')
  return source.slice(source.indexOf('export const CHAT_PERMISSION_MODES'))
    .replace(/(?:  \/\*\*(?:(?!\*\/)[\s\S])*\*\/\n)?  readonly clientRequestId: string\n/, '')
}

it('has the same chat contract as the interface', () => {
  const shared = declarations('xingmang', 'core', 'chat-contract.ts')
  expect(shared.length).toBeGreaterThan(20_000)
  expect(declarations('electron', 'native-chat', 'service-contract.ts')).toBe(shared)
})
