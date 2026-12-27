import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createGroupChatFolders } from './folder-list'

let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-group-folders-')))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('folders used by group chats', () => {
  it('keeps each folder in the list of the account it was made for, whoever is signed in by then', async () => {
    let userId = 7
    const projects = path.join(root, 'projects')
    fs.mkdirSync(projects)
    const folders = createGroupChatFolders({
      root: path.join(root, 'lists'),
      platform: process.platform,
      home: root,
      projectsDirectory: () => projects,
      currentLease: () => ({ siteId: 'xm', userId, sessionRevision: userId }),
      pickFolder: async () => null,
    })
    const owner = { siteId: 'xm', userId: 7 } as const
    userId = 8
    const made = await folders.create('花店', owner)
    expect(await folders.list()).toEqual([])
    expect(await folders.resolve(made.folderId, owner)).toMatchObject({ path: made.path })
    expect(await folders.resolve(made.folderId, { siteId: 'xm', userId: 8 })).toBeNull()
    userId = 7
    expect(await folders.list()).toEqual([{ folderId: made.folderId, name: made.name }])
  })
})
