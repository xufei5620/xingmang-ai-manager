import { describe, expect, it, vi } from 'vitest'
import type { TeamworkStartDraft, TeamworkStartDraftInput } from '../../../../core/teamwork-contract'
import { emptyChoice, toComposerProvider } from '../../chat/provider-options'
import { createFakeProvider } from '../../fake-bridge'
import { createTeamworkStartDraftKeeper, teamworkChoice } from './start-draft'

const refused = (code: 'STORAGE_FAILED' | 'ACCOUNT_SWITCHED') => ({ ok: false, error: { code, customerMessage: '不行', retryable: true } } as const)
const notSaved = '这段内容没能保存到电脑，退出账号或关闭星芒后可能丢失'

function fixture(saved: TeamworkStartDraft | null = null) {
  const keeper = createTeamworkStartDraftKeeper()
  const readStartDraft = vi.fn(async (): Promise<{ ok: true; data: TeamworkStartDraft | null } | ReturnType<typeof refused>> => ({ ok: true, data: saved }))
  const saveStartDraft = vi.fn(async (_input: TeamworkStartDraftInput): Promise<{ ok: true; data: null } | ReturnType<typeof refused>> => ({ ok: true, data: null }))
  const notify = vi.fn()
  const connect = async () => {
    const disconnect = keeper.connect({ readStartDraft, saveStartDraft }, notify)
    await vi.waitFor(() => expect(keeper.getState().reading).toBe(false))
    return disconnect
  }
  return { keeper, readStartDraft, saveStartDraft, notify, connect, last: () => saveStartDraft.mock.lastCall?.[0] }
}

describe('teamwork start draft on the page', () => {
  it('brings back what was written, once, and saves every change after that', async () => {
    const f = fixture({ clientRequestId: 'old', text: '整理资料', folder: { folderId: 'again', name: '项目' } })
    expect(f.keeper.getState().reading).toBe(true)
    const disconnect = await f.connect()
    expect(f.keeper.getState()).toMatchObject({ text: '整理资料', folder: { folderId: 'again', name: '项目' } })
    f.keeper.setText('整理资料和照片')
    expect(f.last()).toMatchObject({ text: '整理资料和照片', folderId: 'again' })
    // 登录续期以后换了一份接口，写着的不能被盘上那份盖掉。
    disconnect()
    await f.connect()
    expect(f.readStartDraft).toHaveBeenCalledTimes(1)
    expect(f.keeper.getState().text).toBe('整理资料和照片')
  })

  it('reads again after a sign-in renewal turned the first read away, without a false alarm', async () => {
    const f = fixture({ clientRequestId: 'old', text: '整理资料', folder: null })
    f.readStartDraft.mockResolvedValueOnce(refused('ACCOUNT_SWITCHED'))
    await f.connect()
    expect(f.notify).not.toHaveBeenCalled()
    f.keeper.connect({ readStartDraft: f.readStartDraft, saveStartDraft: f.saveStartDraft }, f.notify)
    await vi.waitFor(() => expect(f.keeper.getState().text).toBe('整理资料'))
    const failing = fixture()
    failing.readStartDraft.mockResolvedValueOnce(refused('STORAGE_FAILED'))
    await failing.connect()
    expect(failing.notify).toHaveBeenCalledExactlyOnceWith('上次没写完的分工暂时读不出来')
  })

  it('says once that nothing is being saved, and again only after it had recovered', async () => {
    const f = fixture()
    await f.connect()
    f.saveStartDraft.mockResolvedValue(refused('STORAGE_FAILED'))
    f.keeper.setText('一')
    await vi.waitFor(() => expect(f.keeper.atRisk()).toBe(true))
    f.keeper.setText('一二')
    await vi.waitFor(() => expect(f.saveStartDraft).toHaveBeenCalledTimes(2))
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(notSaved)
    f.saveStartDraft.mockResolvedValue({ ok: true, data: null })
    f.keeper.setText('一二三')
    await vi.waitFor(() => expect(f.keeper.atRisk()).toBe(false))
    f.saveStartDraft.mockResolvedValue(refused('STORAGE_FAILED'))
    f.keeper.setText('一二三四')
    await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(2))
  })

  it('keeps naming the lost folder while the words are cleared and put back', async () => {
    const f = fixture({ clientRequestId: 'old', text: '整理资料', folder: null, missingFolder: '项目' })
    await f.connect()
    f.keeper.setText('')
    f.keeper.setText('整理资料')
    expect(f.keeper.getState().missingFolder).toBe('项目')
    expect(f.last()).toMatchObject({ missingFolder: '项目', folderId: null })
    f.keeper.selectFolder({ folderId: 'picked', name: '项目' })
    expect(f.keeper.getState().missingFolder).toBeUndefined()
    expect(f.last()).not.toHaveProperty('missingFolder')
  })

  it('clears only what was started and gives later words a new request id', async () => {
    const f = fixture()
    await f.connect()
    const provider = toComposerProvider(createFakeProvider('codex'))
    f.keeper.setText('整理资料')
    f.keeper.selectFolder({ folderId: 'picked', name: '项目' })
    f.keeper.changeSelection(provider, { modelId: provider.models[1].id })
    f.keeper.submit('request')
    expect(f.last()).toMatchObject({ clientRequestId: 'request', text: '整理资料' })
    f.keeper.accepted('整理资料', 'picked')
    expect(f.keeper.getState()).toMatchObject({ text: '', folder: null, changes: {}, coordinatorId: undefined })
    expect(f.last()?.clientRequestId).not.toBe('request')
    f.keeper.setText('写月报')
    f.keeper.submit('second')
    f.keeper.setText('写月报，再加一张表')
    f.keeper.selectFolder({ folderId: 'other', name: '别的' })
    f.keeper.accepted('写月报', null)
    expect(f.keeper.getState()).toMatchObject({ text: '写月报，再加一张表', folder: { folderId: 'other' } })
    expect(f.last()?.clientRequestId).not.toBe('second')
  })

  it('lays the choices made on the page over the home defaults', () => {
    const provider = toComposerProvider(createFakeProvider('codex'))
    const [first, second] = provider.models
    const base = { ...emptyChoice, modelId: first.id, permissionMode: 'ask' as const }
    expect(teamworkChoice(provider, base, {})).toBe(base)
    expect(teamworkChoice(provider, base, { codex: { modelId: second.id } })).toMatchObject({ modelId: second.id, permissionMode: 'ask' })
    expect(teamworkChoice(provider, base, { claude: { modelId: second.id } })).toBe(base)
  })
})
