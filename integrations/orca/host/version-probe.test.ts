import { describe, expect, it } from 'vitest'
import { readVersion } from './version-probe'

describe('MSIX probe reply', () => {
  const record = (version: unknown) => JSON.stringify({ schema: 1, tool: 'codex', version }) + '\n'
  it('separates missing, installed, invalid and unrelated packages', () => {
    expect(readVersion('codex', record('12.0.65535.2'))).toBe('12.0.65535.2')
    expect(readVersion('codex', record(null))).toBeNull()
    expect(readVersion('claude', record(null))).toBeUndefined()
    for (const input of [record('2.3.4.65536'), record('1.2.3'), record('001.2.3.4'),
      record(1), 'noise', record(null) + record(null), '{"schema":2,"tool":"codex","version":null}\n',
      '{"schema":1,"tool":"codex","version":null,"path":"private"}\n']) {
      expect(readVersion('codex', input)).toBeUndefined()
    }
  })
})
