import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { settleSecretLookalikes } from './codex-remote-lookalikes'
import { redactRemoteText } from './codex-remote-text'

const value = 'Zq8xW2mN4pR7tY1u'

function hidesNothing(command: string): boolean {
  const settled = settleSecretLookalikes(command)
  return redactRemoteText(settled, { homeDirectory: '/Users/alice', platform: 'darwin', secrets: [] }) === settled
}

const lookalikes = [
  'rg "token:" src', "grep -rn 'password=' .", 'grep -rn token= src/', 'grep -rn token: .', 'cat a.env | grep password=', 'git grep -n "x-api-key:"', 'rg "token: string" src/a.ts',
  'rg "apiKey: string|token: string" src', "grep -n 'token\\|secret=' a.ts | grep -v 'password:'", 'grep -A 3 "Authorization: Bearer" src',
  `/bin/zsh -lc 'rg -n "token:" src 2>/dev/null | head -5'`, 'cd app && rg "cookie=" src', '/usr/bin/grep "api_key = os.environ" a.py',
  'sort --key=2 a.csv', 'sort -t, --key=2,2n --key 3 a.csv', 'cat a.csv | sort --key=1.2',
  'curl "https://a.example/list?page_token=2"', 'curl https://a.example/list?size=5&page_token=12', "curl 'https://a.example/?nextPageToken=3&size=5'",
]

const secrets = [
  `rg "token: ${value}" src`, `grep password=${value} a.env`, 'grep "password=hunter2" a.env', 'grep "password= hunter2" a.env', 'grep password="hunter2" a.env',
  'rg "token: string hunter2" src', 'rg "token: stringhunter2" src', `rg "token:" src --token ${value}`, `rg "token:" src; export token=${value}`,
  `rg "token:" src && curl -H "Authorization: Bearer ${value}" https://a.example`, 'echo "x; grep " password=" hunter2"', 'grep x # it\'s password= hunter2\'s',
  'export password=" hunter2"', 'echo "token: hunter2"', 'password= hunter2', `rg "token:" $(curl -d token=${value} https://a.example)`, "grep x <<'E'\npassword=hunter2\nE",
  `/bin/zsh -lc 'rg "token:" src; login --password hunter2'`, `rg "sk-${value}"`, `rg "token:" -e '${Buffer.from(`{"token":"${value}"}`).toString('base64')}'`,
  'mytool --key=2', 'sort --key=hunter2', 'sort --key=2hunter2', 'sort --key=2"hunter2"', 'sort --key=123456', 'sort --token=2', 'echo sort --key=2',
  `curl "https://a.example/list?page_token=${value}"`, 'curl "https://a.example/list?page_token=2abc"', 'curl "https://a.example/list?token=2"', 'curl "https://a.example/list?key=2"',
  'curl "https://a.example/list?page_token=123456"', `curl "https://a.example/list?page_token=12""${value}"`, `curl 'https://a.example/list?page_token=12'${value}`,
  `curl https://a.example/list?page_token=12\u3000${value}`, `grep password: ${value} a.env`, `grep token= ${value}`, 'curl "https://a.example/list?access_token=2"',
]

describe('codex remote lookalikes', () => {
  it('lets words searched for in code, sort columns and page numbers through', () => {
    for (const command of lookalikes) expect(hidesNothing(command), command).toBe(true)
  })

  it('still finds a real secret in every spelling next to them', () => {
    for (const command of secrets) expect(hidesNothing(command), command).toBe(false)
  })

  it('does not split words at blanks the shell keeps inside them', () => {
    for (const blank of ['\u3000', '\u00a0', '\r', '\v', '\f']) {
      expect(hidesNothing(`grep password=${blank}${value} a.env`), JSON.stringify(blank)).toBe(false)
      expect(hidesNothing(`grep "password="${blank}${value} a.env`), JSON.stringify(blank)).toBe(false)
    }
  })

  it('never lets a secret through beside a lookalike, with random inputs', () => {
    const name = fc.constantFrom('token', 'password', 'api_key', 'x-api-key', 'client_secret', 'Cookie')
    const spell = fc.constantFrom<(field: string) => string>(
      (field) => `${field}=${value}`, (field) => `"${field}: ${value}"`, (field) => `'${field}=${value}'`, (field) => `${field}="${value}"`, (field) => `${field}=' ${value}'`,
      (field) => `'{"${field}":"${value}"}'`, (field) => `"{\\"${field}\\":\\"${value}\\"}"`, (field) => `https://a.example/?${field}=${value}&page_token=2`,
    )
    const joint = fc.constantFrom(' ', ' | ', '; ', ' && ', '\n', ' > ', ' "', " '", '"', "'", ' #', ' \\')
    fc.assert(fc.property(fc.constantFrom(...lookalikes), fc.constantFrom(...lookalikes), joint, joint, name, spell, (before, after, first, second, field, write) => {
      const command = `${before}${first}${write(field)}${second}${after}`
      expect(hidesNothing(command), command).toBe(false)
    }), { numRuns: 5_000 })
  })

  it('finishes quickly on huge commands', () => {
    const started = Date.now()
    for (const text of ['"', "'", '\\', 'token:', 'a ', 'grep "token:" ', '$', '#', '?page_token=', '--key=2,', 'a-', 'sh -c ']) settleSecretLookalikes(`rg ${text.repeat(1_000_000 / text.length)}`)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})
