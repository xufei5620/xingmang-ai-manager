import { describe, expectTypeOf, it } from 'vitest'
import type * as contract from '../ui-bridge/core/group-chat-contract'
import type { GroupChatService } from './service'
import type * as local from './types'

// 类型用的是生成的那一份。这里只盯有意不同的几样：主进程给出去的界面都认得，界面传进来的主进程都收得下。
describe('group chat contract', () => {
  it('only narrows requests and responses to their ids', () => {
    expectTypeOf<contract.GroupChatRespondInput>().toExtend<local.GroupChatRespondInput>()
    expectTypeOf<contract.GroupChatView>().toExtend<local.GroupChatView>()
    expectTypeOf<Omit<local.GroupChatView, 'members'>>().toEqualTypeOf<Omit<contract.GroupChatView, 'members'>>()
  })

  it('offers every operation of the interface contract that needs no window of the system', () => {
    expectTypeOf<Exclude<keyof contract.GroupChatDomainService, keyof GroupChatService>>()
      .toEqualTypeOf<'listFolders' | 'chooseFolder' | 'chooseImages' | 'showInFolder' | 'listFollowUpDrafts' | 'saveFollowUpDraft' | 'readStartDraft' | 'saveStartDraft'>()
  })
})
