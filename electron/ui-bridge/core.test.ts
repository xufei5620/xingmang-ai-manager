import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { readContractCopies, targetDirectory } = createRequire(__filename)('../../scripts/sync-ui-contracts.cjs') as {
  readContractCopies(): Map<string, string>
  targetDirectory: string
}

describe('interface contract copies', () => {
  it('stay identical to xingmang/core (run node scripts/sync-ui-contracts.cjs after changing a contract)', () => {
    const copies = readContractCopies()
    expect(fs.readdirSync(targetDirectory).sort()).toEqual([...copies.keys()].sort())
    for (const [name, content] of copies) {
      expect(fs.readFileSync(path.join(targetDirectory, name), 'utf8').replaceAll('\r\n', '\n'), name).toBe(content)
    }
  })
})
