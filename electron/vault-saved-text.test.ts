import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chatHistoryDirectoryName } from './ai-chat-history-store'
import { CanvasPromptPresetStore } from './canvas-prompt-preset-store'
import { accountRealms, type AccountRealmId } from './realm-account'
import type { VaultContext } from './vault-context'
import { inspectSavedText } from './vault-saved-text'

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-vault-saved-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function context(realmId: AccountRealmId = 'xm-account', userId = '7', assertCurrent = () => {}): VaultContext {
  const { siteId, origin } = accountRealms[realmId]
  return {
    userData: root, legacyOutputRoot: path.join(root, 'output'),
    identity: { realmId, userId, siteId, accountOrigin: origin, sessionRevision: 1 },
    assertCurrent,
  }
}

function writeIndex(change: object, owner = 'xm-account:7'): string {
  const directory = path.join(root, 'chat-history', chatHistoryDirectoryName(owner))
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, 'index.json')
  fs.writeFileSync(file, JSON.stringify({ version: 3, owner, conversations: [], ...change }))
  return file
}

async function savePrompt(userId: number, name: string, prompt: string, realm = ''): Promise<string> {
  const rootDirectory = path.join(root, realm, 'canvas-content')
  await new CanvasPromptPresetStore({ rootDirectory }).create(userId, { name, prompt })
  return path.join(rootDirectory, 'user-' + userId, 'prompt-presets.json')
}

describe('text the customer saved in 0.2.27', () => {
  it('lists nothing and creates nothing when neither kind was ever saved', async () => {
    writeIndex({})
    const before = fs.readdirSync(root, { recursive: true })
    expect(await inspectSavedText(context())).toEqual([])
    expect(fs.readdirSync(root, { recursive: true })).toEqual(before)
  })

  it('reads both kinds back in full without touching the original files', async () => {
    const files = [
      writeIndex({ phrases: ['每次都用中文回答', '先列计划\n再动手', '', 5, 'x'.repeat(2_001)] }),
      await savePrompt(7, '商品图', '白底，柔光\n正面'),
    ]
    const read = () => files.map((file) => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs])
    const before = read()
    const saved = await inspectSavedText(context())
    expect(saved.map(({ kind, title, preview, state }) => [kind, title, preview, state])).toEqual([
      ['phrases', '常用的话', '2 条', 'ready'], ['prompts', '画布提示词', '1 条', 'ready'],
    ])
    expect(await saved[0].readSaved()).toBe('每次都用中文回答\n\n先列计划\n再动手')
    expect(await saved[1].readSaved()).toBe('商品图\n白底，柔光\n正面')
    expect(read()).toEqual(before)
  })

  it('does not repeat the line a prompt was named after', async () => {
    const long = '一只橘猫坐在窗台上'.repeat(12) + '\n暖光'
    await savePrompt(7, '一只橘猫坐在窗台上', '一只橘猫坐在窗台上')
    await savePrompt(7, long.slice(0, 60), long)
    // A name the customer typed stays, even when the prompt happens to begin with it.
    await savePrompt(7, '橘猫', '橘猫坐在窗台上')
    const [saved] = await inspectSavedText(context())
    expect(await saved.readSaved()).toBe(['橘猫\n橘猫坐在窗台上', long, '一只橘猫坐在窗台上'].join('\n\n'))
  })

  it('never shows what another account or the other site saved', async () => {
    writeIndex({ phrases: ['另一个人的'] }, 'xm-account:8')
    writeIndex({ phrases: ['另一站的'] }, 'api-account:7')
    // 文件放对了位置、里面写的是别人，也不能认。
    writeIndex({ owner: 'xm-account:8', phrases: ['冒充的'] })
    await savePrompt(8, '别人的', '别人的提示词')
    expect(await inspectSavedText(context())).toEqual([])
    const other = await inspectSavedText(context('api-account'))
    expect(other).toHaveLength(1)
    expect(await other[0].readSaved()).toBe('另一站的')
  })

  it('says a damaged prompt file cannot be read and leaves it where it is', async () => {
    const file = await savePrompt(7, '海报', '复古')
    fs.writeFileSync(file, '{')
    writeIndex({ phrases: ['还在的'] })
    expect((await inspectSavedText(context())).map(({ kind, state }) => [kind, state])).toEqual([['phrases', 'ready'], ['prompts', 'damaged']])
    expect(fs.readdirSync(path.dirname(file))).toEqual(['prompt-presets.json'])
    expect(fs.readFileSync(file, 'utf8')).toBe('{')
  })

  it('hides a key the customer pasted into a prompt', async () => {
    await savePrompt(7, '接口', '用 sk-abcdefghijklmnopqrstuvwxyz0123456789 调用')
    const [prompts] = await inspectSavedText(context())
    expect(await prompts.readSaved()).toBe('接口\n用 [已隐去] 调用')
  })

  it('stops instead of listing a placeholder once the account has changed', async () => {
    await savePrompt(7, '海报', '复古')
    let current = true
    const saved = await inspectSavedText(context('xm-account', '7', () => { if (!current) throw new Error('账号已经切换') }))
    current = false
    await expect(saved[0].readSaved()).rejects.toThrow('账号已经切换')
    await expect(inspectSavedText(context('xm-account', '7', () => { throw new Error('账号已经切换') }))).rejects.toThrow('账号已经切换')
  })
})
