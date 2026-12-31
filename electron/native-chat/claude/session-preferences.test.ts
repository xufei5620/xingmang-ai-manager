import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createClaudeNativeChatAdapter } from './adapter'
import { writeFakeClaudeCliScript } from './fake-claude-cli.test-support'
import { buildClaudeSystemPromptAddition, type ClaudeSessionPreferences } from './session-preferences'

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('what the customer set for Claude Code', () => {
  it('answers in Chinese by default, and lets what the customer wrote win', () => {
    expect(buildClaudeSystemPromptAddition(' \n ')).toBe(buildClaudeSystemPromptAddition(''))
    expect(buildClaudeSystemPromptAddition('')).toContain('始终用简体中文回复')
    expect(buildClaudeSystemPromptAddition('')).not.toContain('自定义指令')
    const added = buildClaudeSystemPromptAddition('  Reply in English.\n删除文件前先问我  ')
    expect(added.endsWith('\n\nReply in English.\n删除文件前先问我')).toBe(true)
    expect(added.indexOf('以这里为准')).toBeGreaterThan(added.indexOf('始终用简体中文回复'))
  })

  function sandbox() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'xm-claude-preferences-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const script = writeFakeClaudeCliScript(root)
    const seen = path.join(root, 'seen.jsonl')
    writeFileSync(seen, '')
    const launcher = path.join(root, 'launcher.cjs')
    // Writes down how each conversation was started: the command line, the settings file and the first line it was sent.
    writeFileSync(launcher, `
      const fs = require('node:fs')
      const at = process.argv.indexOf('--settings')
      if (at > 0 && !process.argv.includes('--no-session-persistence')) {
        const entry = { argv: process.argv.slice(2), settings: JSON.parse(fs.readFileSync(process.argv[at + 1], 'utf8')) }
        process.stdin.once('data', (chunk) => {
          entry.request = JSON.parse(chunk.toString('utf8').split('\\n')[0]).request
          fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify(entry) + '\\n')
        })
      }
      require(${JSON.stringify(script)})
    `)
    async function open(readPreferences?: () => ClaudeSessionPreferences, nativeSessionId?: string, workspaceNotice?: string) {
      const adapter = createClaudeNativeChatAdapter({
        resolveCredentials: () => null, tempRootDir: path.join(root, 'settings'), readPreferences, workspaceNotice,
        resolveCommand: async () => ({ executable: process.execPath, argv: [launcher] }),
        env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'config') },
      })
      cleanups.push(() => adapter.forceTerminate())
      await adapter.openOrResumeSession({ projectFolder: root, permissionMode: 'ask', nativeSessionId })
      const lines = readFileSync(seen, 'utf8').trim().split('\n')
      return JSON.parse(lines[lines.length - 1]) as {
        argv: string[]
        settings: Record<string, unknown>
        request: { subtype: string; appendSystemPrompt?: string }
      }
    }
    return { open }
  }

  it('hands both to a new and to a resumed conversation, and never puts the words on the command line', async () => {
    const { open } = sandbox()
    let preferences: ClaudeSessionPreferences = { instructions: '先说结论', hidesCommitAttribution: true }
    const first = await open(() => preferences)
    expect(first.request).toEqual({ subtype: 'initialize', appendSystemPrompt: buildClaudeSystemPromptAddition('先说结论') })
    expect(first.settings.attribution).toEqual({ commit: '', pr: '' })
    expect(first.argv.join(' ')).not.toContain('先说结论')
    // The folders of the customer and of the project stay unread.
    expect(first.argv).toContain('--setting-sources=')

    preferences = { instructions: '', hidesCommitAttribution: false }
    const later = await open(() => preferences, '3f0c0b52-9f3f-4b8e-8f43-0d5b4b1f7a10')
    expect(later.argv).toContain('--resume')
    expect(later.request.appendSystemPrompt).toBe(buildClaudeSystemPromptAddition(''))
    expect(later.settings).not.toHaveProperty('attribution')
  })

  it('keeps the shared workspace notice out of the arguments and settings and preserves custom instructions', async () => {
    const { open } = sandbox()
    const notice = '测试用共用目录说明'
    const first = await open(undefined, undefined, notice)
    expect(first.request.appendSystemPrompt).toBe(notice)
    const later = await open(() => ({ instructions: '先说结论', hidesCommitAttribution: true }), '3f0c0b52-9f3f-4b8e-8f43-0d5b4b1f7a10', notice)
    expect(later.request.appendSystemPrompt).toContain(buildClaudeSystemPromptAddition('先说结论'))
    expect(later.request.appendSystemPrompt?.split(notice)).toHaveLength(2)
    expect(JSON.stringify([first.argv, first.settings, later.argv, later.settings])).not.toContain(notice)
  })

  it.each([true, false])('applies only the attribution setting to a hidden chat (hide: %s)', async hidesCommitAttribution => {
    const { request, settings } = await sandbox().open(() => ({ hidesCommitAttribution }))
    expect(request).toEqual({ subtype: 'initialize' })
    if (hidesCommitAttribution) expect(settings.attribution).toEqual({ commit: '', pr: '' })
    else expect(settings).not.toHaveProperty('attribution')
  })

  it('sends neither a prompt nor an attribution override without preferences', async () => {
    const { request, settings } = await sandbox().open()
    expect(request).toEqual({ subtype: 'initialize' })
    expect(settings).not.toHaveProperty('attribution')
  })
})
