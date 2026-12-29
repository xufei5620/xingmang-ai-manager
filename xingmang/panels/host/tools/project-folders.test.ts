import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type ChatBridgeService } from '../../../core/index'
import { settle } from '../fake-bridge'
import { createProjectFolders } from './project-folders'

type Status = ChatBridgeService['getProjectFolderStatus']

describe('whether the folder of a project can be used', () => {
  it('asks again every time, since a drive can come back, and keeps the last answer when none comes', async () => {
    const getProjectFolderStatus = vi.fn<Status>().mockResolvedValueOnce(uiOk({ available: false })).mockResolvedValueOnce(uiErr('UNSUPPORTED', '')).mockRejectedValueOnce(new Error('gone')).mockResolvedValueOnce(uiOk({ available: true }))
    const folders = createProjectFolders({ getProjectFolderStatus })
    const seen: Array<boolean | undefined> = [folders.getState().get('p1')]
    for (let turn = 0; turn < 4; turn += 1) {
      await folders.check('p1')
      seen.push(folders.getState().get('p1'))
    }
    expect(seen).toEqual([undefined, false, false, false, true])
    expect(folders.getState().has('p2')).toBe(false)
  })

  it('listens to the last question only, and to the customer who just chose another folder', async () => {
    const answers: Array<(available: boolean) => void> = []
    const getProjectFolderStatus: Status = () => new Promise((resolve) => { answers.push((available) => resolve(uiOk({ available }))) })
    const folders = createProjectFolders({ getProjectFolderStatus })
    void folders.check('p1')
    void folders.check('p1')
    answers[1](true)
    await settle()
    answers[0](false)
    await settle()
    expect(folders.getState().get('p1')).toBe(true)
    void folders.check('p1')
    folders.accept('p1')
    answers[2](false)
    await settle()
    expect(folders.getState().get('p1')).toBe(true)
  })
})
