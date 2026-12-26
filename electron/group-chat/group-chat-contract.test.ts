import { describe, expect, expectTypeOf, it } from 'vitest'
import type * as core from '../../xingmang/core/group-chat-contract'
import { GROUP_CHAT_LIMITS } from '../../xingmang/core/group-chat-contract'
import type { GroupChatService } from './service'
import type * as local from './types'
import { groupChatLimits } from './types'

// electron/ 抄了一份 core 的类型。这里盯着两边：主进程给出去的界面都认得，界面传进来的主进程都收得下。
describe('group chat contract', () => {
  it('matches the interface contract', () => {
    expect(groupChatLimits).toEqual(GROUP_CHAT_LIMITS)
    expectTypeOf<local.GroupChatErrorCode>().toEqualTypeOf<core.GroupChatErrorCode>()
    expectTypeOf<local.GroupChatAttachmentView>().toEqualTypeOf<core.GroupChatAttachmentView>()
    expectTypeOf<local.GroupChatMemberOption>().toEqualTypeOf<core.GroupChatMemberOption>()
    expectTypeOf<local.GroupChatFolderInspection>().toEqualTypeOf<core.GroupChatFolderInspection>()
    expectTypeOf<local.GroupChatStartInput>().toEqualTypeOf<core.GroupChatStartInput>()
    expectTypeOf<local.GroupChatFollowUpInput>().toEqualTypeOf<core.GroupChatFollowUpInput>()
    expectTypeOf<local.GroupChatGroupInput>().toEqualTypeOf<core.GroupChatGroupInput>()
    expectTypeOf<local.GroupChatInspectFolderInput>().toEqualTypeOf<core.GroupChatInspectFolderInput>()
    expectTypeOf<local.GroupChatResumeInput>().toEqualTypeOf<core.GroupChatResumeInput>()
    expectTypeOf<local.GroupChatStopInput>().toEqualTypeOf<core.GroupChatStopInput>()
    expectTypeOf<local.GroupChatPreviewAdoptionInput>().toEqualTypeOf<core.GroupChatPreviewAdoptionInput>()
    expectTypeOf<local.GroupChatAdoptInput>().toEqualTypeOf<core.GroupChatAdoptInput>()
    expectTypeOf<local.GroupChatAdoptionPreview>().toEqualTypeOf<core.GroupChatAdoptionPreview>()
    expectTypeOf<local.GroupChatVersionDetail>().toEqualTypeOf<core.GroupChatVersionDetail>()
    expectTypeOf<local.GroupChatDeletionPreview>().toEqualTypeOf<core.GroupChatDeletionPreview>()
    expectTypeOf<Omit<local.GroupChatMemberView, 'pendingRequest'>>().toEqualTypeOf<Omit<core.GroupChatMemberView, 'pendingRequest'>>()
    expectTypeOf<Omit<local.GroupChatView, 'members'>>().toEqualTypeOf<Omit<core.GroupChatView, 'members'>>()
    // 批准和提问主进程原样转，只认编号那几项。
    expectTypeOf<core.GroupChatRespondInput>().toExtend<local.GroupChatRespondInput>()
    expectTypeOf<core.GroupChatView>().toExtend<local.GroupChatView>()
  })

  it('offers every operation of the interface contract', () => {
    expectTypeOf<Exclude<keyof core.GroupChatDomainService, keyof GroupChatService>>().toEqualTypeOf<never>()
  })
})
