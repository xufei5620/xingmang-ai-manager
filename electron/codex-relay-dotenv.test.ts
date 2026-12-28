import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCodexRelayDotenv, codexDotenvIsOnlyRelayBlock, stripCodexRelayDotenv, syncCodexRelayDotenv } from './codex-relay-dotenv'

const hosts = ['relay.test', 'relay2.test']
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
  it('adds the direct hosts after what the computer already had, in both spellings', () => {
    const content = buildCodexRelayDotenv(null, true, ['corp.example, relay.test', undefined], hosts)
    // 本机地址要在：这份文件会盖过首页 Codex 对话给的 NO_PROXY，少了它本机转发就被送进代理。
    const value = 'corp.example,relay.test,relay2.test,127.0.0.1,localhost,::1'
    expect(content).toContain(`\nNO_PROXY='${value}'\nno_proxy='${value}'\n`)
    expect(codexDotenvIsOnlyRelayBlock(content ?? '')).toBe(true)
  })

  it('keeps what the customer wrote, writes once, and takes only its own lines out', () => {
    const own = '# mine\r\nMY_KEY="a b"'
    const once = buildCodexRelayDotenv(own, true, [], hosts)
    expect(once?.startsWith(`${own}\n`)).toBe(true)
    expect(buildCodexRelayDotenv(once, true, [], hosts)).toBe(once)
    expect(buildCodexRelayDotenv(once, false, [], hosts)).toBe(own)
    expect(codexDotenvIsOnlyRelayBlock(once ?? '')).toBe(false)
  })

  it.each(['NO_PROXY=mine.example\n', 'export no_proxy = mine.example\n'])('leaves a NO_PROXY of the customer in charge (%s)', (own) => {
    expect(buildCodexRelayDotenv(own, true, [], hosts)).toBe(own)
  })

  it.each(["a'\nEVIL=1", 'a$HOME', 'a\\b', 'a"b'])('writes nothing when the inherited value could leave its quotes (%j)', (value) => {
    expect(buildCodexRelayDotenv('A=1\n', true, [value], hosts)).toBe('A=1\n')
  })

  it('does not swallow customer lines after a block that lost its end', () => {
    const [start] = (buildCodexRelayDotenv(null, true, [], hosts) ?? '').split('\n')
    expect(stripCodexRelayDotenv(`${start}\nA=1\nB=2\nC=3\nD=4\n`)).toBe('A=1\nB=2\nC=3\nD=4\n')
  })

  it('keeps what the customer added after its lines', () => {
    expect(buildCodexRelayDotenv(`${buildCodexRelayDotenv(null, true, [], hosts)}LATER=1\n`, false)).toBe('LATER=1\n')
    expect(buildCodexRelayDotenv(`${buildCodexRelayDotenv('A=1', true, [], hosts)}LATER=1`, false)).toBe('A=1\nLATER=1')
  })

  it('gives back exactly what was there with random inputs', () => {
    const line = fc.oneof(fc.string(), fc.constantFrom('', '\r', 'A=1', '# 说明'))
    fc.assert(fc.property(fc.option(fc.array(line).map((lines) => lines.join('\n'))), fc.string(), (own, inherited) => {
      const added = buildCodexRelayDotenv(own, true, [inherited], hosts)
      expect(buildCodexRelayDotenv(added, true, [inherited], hosts)).toBe(added)
      expect(buildCodexRelayDotenv(added, false)).toBe(own)
    }))
  })
})

describe('syncCodexRelayDotenv', () => {
  it('creates the file, leaves it alone when nothing changed, and removes it again', async () => {
    const home = codexHome()
    const file = path.join(home, '.env')
    expect(await syncCodexRelayDotenv(home, false, {})).toBe(false)
    expect(fs.existsSync(file)).toBe(false)
    expect(await syncCodexRelayDotenv(home, true, { No_Proxy: 'corp.example' })).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toContain("NO_PROXY='corp.example,")
    expect(await syncCodexRelayDotenv(home, true, { No_Proxy: 'corp.example' })).toBe(false)
    expect(await syncCodexRelayDotenv(home, false, {})).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('leaves an empty file of the customer in place', async () => {
    const home = codexHome()
    const file = path.join(home, '.env')
    fs.writeFileSync(file, '')
    await syncCodexRelayDotenv(home, true, {})
    await syncCodexRelayDotenv(home, false, {})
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
    await expect(syncCodexRelayDotenv(home, true, {})).rejects.toThrow('不是 UTF-8')
    await expect(syncCodexRelayDotenv(home, false, {})).rejects.toThrow('不是 UTF-8')
    expect(fs.readFileSync(file).equals(original)).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('refuses to write through a link', async () => {
    const home = codexHome()
    const target = path.join(codexHome(), 'elsewhere')
    fs.writeFileSync(target, 'A=1\n', 'utf8')
    fs.symlinkSync(target, path.join(home, '.env'))
    await expect(syncCodexRelayDotenv(home, true, {})).rejects.toThrow()
    expect(fs.readFileSync(target, 'utf8')).toBe('A=1\n')
  })
})
