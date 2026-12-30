import {
  parseAdoptInput, parseChooseImagesInput, parseFollowUpDraft, parseFollowUpInput, parseGroupInput, parseInspectFolderInput, parsePagePictureInput,
  parsePreviewAdoptionInput, parseRespondInput, parseRoundInput, parseResumeInput, parseShowInFolderInput, parseStartDraft, parseStartInput, parseStopInput, parseUndoInput, parseVersionInput,
} from '../../group-chat/inputs'
import type { GroupChatDomainService, GroupChatRespondInput } from '../core/group-chat-contract'
import { UiBridgeValidationError, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

/** 先挡掉多出来的字段，再由群聊自己那份逐项核对、重新拼一个。 */
function checked<TInput>(keys: readonly string[], parse: (value: unknown) => TInput): (value: unknown) => TInput {
  return (value) => {
    const input = requirePlainObject(value, keys, '群聊')
    try {
      return parse(input)
    } catch {
      throw new UiBridgeValidationError('群聊内容格式错误')
    }
  }
}

const group = checked(['groupId'], parseGroupInput)
const version = checked(['groupId', 'providerId', 'version'], parseVersionInput)

export const groupChatDomain = defineUiDomain<GroupChatDomainService>()({
  id: 'groupChat',
  events: 'account',
  methods: {
    readStartDraft: { log: 'secret', input: 'none' },
    saveStartDraft: { log: 'secret', input: checked(['clientRequestId', 'text', 'providerIds', 'folder', 'attachments'], parseStartDraft) },
    listFollowUpDrafts: { log: 'secret', input: 'none' },
    saveFollowUpDraft: { log: 'secret', input: checked(['groupId', 'text', 'clientRequestId', 'attachments', 'target', 'chosenIds', 'unconfirmed'], parseFollowUpDraft) },
    listFolders: { log: 'quiet-success', input: 'none' },
    chooseFolder: { log: 'normal', input: 'none' },
    chooseImages: { log: 'normal', input: checked(['attached', 'source', 'files'], parseChooseImagesInput) },
    showInFolder: { log: 'secret', input: checked(['groupId', 'relativePath', 'version', 'kept'], parseShowInFolderInput) },
    getSnapshot: { log: 'quiet-success', input: 'none' },
    listMembers: { log: 'quiet-success', input: 'none' },
    inspectFolder: { log: 'quiet-success', input: checked(['folderId'], parseInspectFolderInput) },
    start: {
      log: 'secret',
      input: checked(['clientRequestId', 'text', 'providerIds', 'folder', 'includeSecretFiles', 'downloadCloudFiles', 'attachments'], parseStartInput),
    },
    cancelStart: { log: 'normal', input: group },
    followUp: { log: 'secret', input: checked(['groupId', 'clientRequestId', 'text', 'providerIds', 'references', 'attachments', 'replacePreviewIds'], parseFollowUpInput) },
    resume: { log: 'normal', input: checked(['groupId', 'providerId', 'clientRequestId'], parseResumeInput) },
    stop: { log: 'normal', input: checked(['groupId', 'providerId', 'afterAdoption'], parseStopInput) },
    // 核对时已经照契约的样子重新拼过，这里只是把类型写回来。
    respond: { log: 'secret', input: checked(['groupId', 'providerId', 'response'], (value) => parseRespondInput(value) as GroupChatRespondInput) },
    readAnswers: { log: 'quiet-success', input: group },
    readRound: { log: 'quiet-success', input: checked(['groupId', 'round'], parseRoundInput) },
    selectVersion: { log: 'normal', input: version },
    describeVersion: { log: 'quiet-success', input: version },
    getPagePicture: { log: 'quiet-success', input: checked(['groupId', 'providerId', 'version', 'device'], parsePagePictureInput) },
    previewAdoption: { log: 'quiet-success', input: checked(['groupId', 'providerId', 'version', 'destination'], parsePreviewAdoptionInput) },
    adopt: { log: 'secret', input: checked(['previewId', 'conflictChoices', 'deletePaths'], parseAdoptInput) },
    previewUndo: { log: 'quiet-success', input: group },
    undoAdoption: { log: 'normal', input: checked(['groupId', 'previewId', 'earlierFolder', 'keepNoticeId', 'notice'], parseUndoInput) },
    previewDeletion: { log: 'quiet-success', input: group },
    deleteGroup: { log: 'normal', input: group },
  },
})
