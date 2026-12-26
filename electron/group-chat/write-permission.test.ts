import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { judgeWriteTargets } from './write-permission'

let root: string
let work: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'group-write-')))
  work = path.join(root, 'work', 'codex')
  fs.mkdirSync(path.join(work, 'img'), { recursive: true })
  fs.writeFileSync(path.join(work, 'index.html'), 'a')
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function judge(...paths: string[]) {
  return judgeWriteTargets(work, { paths })
}

describe('judgeWriteTargets', () => {
  it('allows existing and new files inside the member own copy', () => {
    expect(judge(path.join(work, 'index.html'), path.join(work, 'new', 'page.html'))).toBe('allow')
  })

  it('denies anything outside, including another member copy', () => {
    expect(judge(path.join(root, 'work', 'claude', 'index.html'))).toBe('deny')
    expect(judge(path.join(work, 'index.html'), path.join(root, 'other.txt'))).toBe('deny')
    expect(judge(`${work}-2${path.sep}a.txt`)).toBe('deny')
    expect(judge(`${work}${path.sep}..${path.sep}claude${path.sep}a.txt`)).toBe('deny')
  })

  it('asks when the request could not be read in full', () => {
    expect(judgeWriteTargets(work, null)).toBe('ask')
    expect(judge()).toBe('ask')
    expect(judge('index.html')).toBe('ask')
    expect(judge(`${work}${path.sep}img${path.sep}..${path.sep}a.txt`)).toBe('ask')
  })

  it('asks before tool settings are written, which could turn later commands on', () => {
    expect(judge(path.join(work, '.claude', 'settings.json'))).toBe('ask')
    expect(judge(path.join(work, 'sub', '.codex', 'config.toml'))).toBe('ask')
  })

  it('asks for tool settings however the folder name is written', () => {
    expect(judge(path.join(work, '.Claude', 'settings.json'))).toBe('ask')
    for (const name of ['CLAUDE~1', 'img~2']) expect(judgeWriteTargets(work, { paths: [path.join(work, name, 'settings.json')] }, 'win32')).toBe('ask')
    expect(judgeWriteTargets(work, { paths: [path.join(work, 'draft~final.html')] }, 'win32')).toBe('allow')
  })

  it.runIf(process.platform === 'win32')('asks when Windows knows the folder by a second name', (context) => {
    const folder = path.join(work, '.settings-folder')
    fs.mkdirSync(folder)
    const listing = execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/c', 'dir', '/x', '/a', work], { encoding: 'utf8' })
    const second = /(\S+~\d\S*)\s+\.settings-folder/.exec(listing)?.[1]
    // 这台电脑没开这种写法，就没有第二个名字。
    if (second === undefined) return context.skip()
    expect(judge(path.join(work, second, 'settings.json'))).toBe('ask')
  })

  it('asks instead of refusing when Windows spells the place in its raw form', () => {
    for (const prefix of ['\\\\?\\', '\\\\.\\']) expect(judgeWriteTargets(work, { paths: [`${prefix}C:\\work\\index.html`] }, 'win32')).toBe('ask')
  })

  it('asks for a directory or a hard link', () => {
    expect(judge(path.join(work, 'img'))).toBe('ask')
    fs.linkSync(path.join(work, 'index.html'), path.join(root, 'twin.html'))
    expect(judge(path.join(work, 'index.html'))).toBe('ask')
  })

  it('never allows a write through a link or junction leading out', () => {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(work, 'door'), 'junction')
    expect(judge(path.join(work, 'door', 'a.txt'))).toBe('ask')
  })
})
