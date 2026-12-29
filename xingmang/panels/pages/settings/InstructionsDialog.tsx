import { useState } from 'react'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { FailureLine } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

const maximumLength = 2000
const suggestions = ['使用中文回答', '修改文件前先告知我', '代码附带注释', '回答尽量简洁'] as const

/** 接在原来的后面：去掉末尾的句号分号，用分号隔开。放不下就不加。 */
export function appendInstruction(draft: string, sentence: string): string {
  const before = draft.trim().replace(/[；。;]$/, '')
  const next = before ? `${before}；${sentence}` : sentence
  return [...next].length > maximumLength ? draft : next
}

interface InstructionsDialogProps {
  value: string
  /** 上次没存就关掉的那份。 */
  draft?: string
  retryText?: string
  /** 点“取消”是不要了，给 undefined；按 Esc 或右上角关掉的留着。 */
  onDraftChange(draft: string | undefined): void
  onSave(text: string): Promise<SettingsActionResult>
  onClose(): void
}

export function InstructionsDialog({ value, draft: savedDraft, retryText, onDraftChange, onSave, onClose }: InstructionsDialogProps) {
  const draft = savedDraft ?? value
  const [failure, setFailure] = useState<string>()
  const retryWrite = retryText === draft.trim()
  const { pending, run } = useSettingsAction()
  const length = [...draft].length

  function discard() {
    onDraftChange(undefined)
    onClose()
  }

  async function save() {
    const result = await run(() => onSave(draft.trim()))
    if (!result) return
    if (result.ok) discard()
    else setFailure(result.message)
  }

  return (
    <SettingsSubdialog
      label="自定义指令"
      width={600}
      top={190}
      onClose={onClose}
      footer={(
        <>
          <Button variant="quiet" onClick={discard}>取消</Button>
          <span className="xm-spacer" />
          <Button variant="primary" disabled={pending || length > maximumLength || (!retryWrite && draft.trim() === value.trim())} onClick={() => void save()}>
            {retryWrite ? '重试写入' : '保存'}
          </Button>
        </>
      )}
    >
      <h2>自定义指令</h2>
      <p className="settings-lead">写入 Claude Code、Codex 和 Grok 的全局指令，对新对话生效。不适用于内置 DeepSeek。</p>
      <div className="settings-instructions">
        <textarea
          data-autofocus
          // 存好以后草稿就清掉，存的时候还能改的话，后改的会跟着没了。
          readOnly={pending}
          aria-label="自定义指令"
          placeholder="回答语言、语气、格式要求，以及需要先征求同意的操作"
          value={draft}
          onChange={(event) => {
            onDraftChange(event.target.value)
            setFailure(undefined)
          }}
        />
        <span className={length > maximumLength ? 'over' : undefined}>{length.toLocaleString('en-US')} / {maximumLength.toLocaleString('en-US')}</span>
      </div>
      <div className="settings-suggestions">
        <span>添加</span>
        {suggestions.filter((sentence) => !draft.includes(sentence)).map((sentence) => (
          <button key={sentence} type="button" disabled={pending} onClick={() => {
            onDraftChange(appendInstruction(draft, sentence))
            setFailure(undefined)
          }}><Icon name="plus" size={14} />{sentence}</button>
        ))}
      </div>
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}
