import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCodexRelayDotenv, codexDotenvIsOnlyRelayBlock, stripCodexRelayDotenv, syncCodexRelayDotenv } from './codex-relay-dotenv'

const host = 'relay.test'
const directories: string[] = []

function codexHome(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-dotenv-')))
  directories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('buildCodexRelayDotenv', () => {
  it('adds the direct host after what the computer already had, in both spellings', () => {
    const content = buildCodexRelayDotenv(null, host, ['corp.example, relay.test', undefined])
    // 本机地址要在：这份文件会盖过首页 Codex 对话给的 NO_PROXY，少了它本机转发就被送进代理。
    const value = 'corp.example,relay.test,127.0.0.1,localhost,::1'
    expect(content).toContain(`\nNO_PROXY='${value}'\nno_proxy='${value}'\n`)
    expect(codexDotenvIsOnlyRelayBlock(content ?? '')).toBe(true)
  })

  it('keeps what the customer wrote, writes once, and takes only its own lines out', () => {
    const own = '# mine\r\nMY_KEY="a b"'
    const once = buildCodexRelayDotenv(own, host)
    expect(once?.startsWith(`${own}\n`)).toBe(true)
    expect(buildCodexRelayDotenv(once, host)).toBe(once)
    expect(buildCodexRelayDotenv(once, null)).toBe(own)
    expect(codexDotenvIsOnlyRelayBlock(once ?? '')).toBe(false)
  })

  it.each(['NO_PROXY=mine.example\n', 'export no_proxy = mine.example\n'])('leaves a NO_PROXY of the customer in charge (%s)', (own) => {
    expect(buildCodexRelayDotenv(own, host)).toBe(own)
  })

  it.each(["a'\nEVIL=1", 'a$HOME', 'a\\b', 'a"b'])('writes nothing when the inherited value could leave its quotes (%j)', (value) => {
    expect(buildCodexRelayDotenv('A=1\n', host, [value])).toBe('A=1\n')
  })

  it('does not swallow customer lines after a block that lost its end', () => {
    const [start] = (buildCodexRelayDotenv(null, host) ?? '').split('\n')
    expect(stripCodexRelayDotenv(`${start}\nA=1\nB=2\nC=3\nD=4\n`)).toBe('A=1\nB=2\nC=3\nD=4\n')
  })

  it('takes its own lines out from around a line the customer put between them', () => {
    const lines = (buildCodexRelayDotenv('A=1\n', host) ?? '').split('\n')
    lines.splice(3, 0, 'BETWEEN=1')
    expect(buildCodexRelayDotenv(lines.join('\n'), null)).toBe('A=1\nBETWEEN=1\n')
    expect(buildCodexRelayDotenv(lines.filter((line) => !line.includes('结束')).join('\n'), null)).toBe("A=1\nBETWEEN=1\n"
      + `${lines[4]}\n`)
  })

  it('replaces the line it let through when the tool moved to another one', () => {
    const moved = buildCodexRelayDotenv(buildCodexRelayDotenv('A=1\n', host), 'relay2.test')
    expect(moved).toBe(buildCodexRelayDotenv('A=1\n', 'relay2.test'))
    expect(moved).not.toContain('relay.test')
  })

  it('refreshes the Mac block without stale routes and respects customer overrides', () => {
    const original = '\uFEFF# 客户的设置\r\nMINE=1'
    const legacy = buildCodexRelayDotenv(original, host)
    const mac = buildCodexRelayDotenv(legacy, 'next.test', ['app.test'], 'darwin')
    expect(mac).not.toContain('relay.test')
    expect(buildCodexRelayDotenv(mac, 'next.test', ['app.test'], 'darwin')).toBe(mac)
    expect(stripCodexRelayDotenv(mac ?? '')).toBe(original)
    expect(codexDotenvIsOnlyRelayBlock(buildCodexRelayDotenv(null, host, [], 'darwin') ?? '')).toBe(true)
    expect(buildCodexRelayDotenv(mac, host, [], 'win32')).toBe(legacy)
    expect(buildCodexRelayDotenv(mac, host, [], 'linux')).toBe(legacy)
    const customer = 'export no_proxy="mine.test"\r\n'
    expect(buildCodexRelayDotenv(mac + customer, host, [], 'darwin')).toBe(original + '\n' + customer)
  })

  it('keeps what the customer added after its lines', () => {
    expect(buildCodexRelayDotenv(`${buildCodexRelayDotenv(null, host)}LATER=1\n`, null)).toBe('LATER=1\n')
    expect(buildCodexRelayDotenv(`${buildCodexRelayDotenv('A=1', host)}LATER=1`, null)).toBe('A=1\nLATER=1')
  })

  it('gives back exactly what was there with random inputs', () => {
    const line = fc.oneof(fc.string(), fc.constantFrom('', '\r', 'A=1', '# 说明'))
    fc.assert(fc.property(fc.option(fc.array(line).map((lines) => lines.join('\n'))), fc.string(), (own, inherited) => {
      const added = buildCodexRelayDotenv(own, host, [inherited])
      expect(buildCodexRelayDotenv(added, host, [inherited])).toBe(added)
      expect(buildCodexRelayDotenv(added, null)).toBe(own)
      const mac = buildCodexRelayDotenv(own, host, [inherited], 'darwin')
      expect(buildCodexRelayDotenv(mac, host, [inherited], 'darwin')).toBe(mac)
      expect(buildCodexRelayDotenv(mac, null)).toBe(own)
    }))
  })
})

describe('syncCodexRelayDotenv', () => {
  it('creates the file, leaves it alone when nothing changed, and removes it again', async () => {
    const home = codexHome()
    const file = path.join(home, '.env')
    expect(await syncCodexRelayDotenv(home, null, {})).toBe(false)
    expect(fs.existsSync(file)).toBe(false)
    expect(await syncCodexRelayDotenv(home, host, { No_Proxy: 'corp.example' })).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toContain("NO_PROXY='corp.example,")
    expect(await syncCodexRelayDotenv(home, host, { No_Proxy: 'corp.example' })).toBe(false)
    expect(await syncCodexRelayDotenv(home, null, {})).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('only updates lines that are already there when asked to', async () => {
    const home = codexHome()
    expect(await syncCodexRelayDotenv(home, host, {}, true)).toBe(false)
    expect(fs.existsSync(path.join(home, '.env'))).toBe(false)
    await syncCodexRelayDotenv(home, host, {})
    expect(await syncCodexRelayDotenv(home, 'relay2.test', {}, true)).toBe(true)
    expect(fs.readFileSync(path.join(home, '.env'), 'utf8')).toContain("NO_PROXY='relay2.test,")
  })

  it('leaves an empty file of the customer in place', async () => {
    const home = codexHome()
    const file = path.join(home, '.env')
    fs.writeFileSync(file, '')
    await syncCodexRelayDotenv(home, host, {})
    await syncCodexRelayDotenv(home, null, {})
    expect(fs.readFileSync(file, 'utf8')).toBe('')
  })

  // 写回去的是按 UTF-8 读进来的内容：别的编码读进来就已经丢了字节，所以一个字节都不能写。
  it.each([
    ['GBK', Buffer.from([0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0x41, 0x3d, 0x31, 0x0a])],
    ['UTF-16 with a mark', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# 中文\nA=1\n', 'utf16le')])],
    ['UTF-16 without a mark', Buffer.from('A=1\n', 'utf16le')],
    ['one broken byte in the middle', Buffer.concat([Buffer.from('# 中'), Buffer.from([0x80]), Buffer.from('文\nA=1\n')])],
  ])('writes nothing to a file in another encoding (%s)', async (_name, original) => {
    const home = codexHome()
    const file = path.join(home, '.env')
    fs.writeFileSync(file, original)
    await expect(syncCodexRelayDotenv(home, host, {})).rejects.toThrow('不是 UTF-8')
    expect(await syncCodexRelayDotenv(home, null, {})).toBe(false)
    expect(fs.readFileSync(file).equals(original)).toBe(true)
  })

  it('gives a UTF-8 file with a mark back byte for byte', async () => {
    const home = codexHome()
    const file = path.join(home, '.env')
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 中文\r\nA=1')])
    fs.writeFileSync(file, original)
    expect(await syncCodexRelayDotenv(home, host, {})).toBe(true)
    expect(await syncCodexRelayDotenv(home, null, {})).toBe(true)
    expect(fs.readFileSync(file).equals(original)).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('refuses to write through a link', async () => {
    const home = codexHome()
    const target = path.join(codexHome(), 'elsewhere')
    fs.writeFileSync(target, 'A=1\n', 'utf8')
    fs.symlinkSync(target, path.join(home, '.env'))
    await expect(syncCodexRelayDotenv(home, host, {})).rejects.toThrow()
    expect(fs.readFileSync(target, 'utf8')).toBe('A=1\n')
  })
})
