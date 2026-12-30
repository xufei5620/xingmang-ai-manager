import { Children, isValidElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createMockGroupChatView, mockGroupChatMembers } from '../../../core/mocks/group-chat-mock'
import { allFeatures } from '../../fixtures/open-features'
import { FollowUpComposer } from './FollowUpComposer'

const code = '  if (ready) {\n    send()\n  }\n'
const attachments = [{ id: 'photo', name: '配图.jpg', icon: 'image' }] as const

function doNothing() {}

interface Editor {
  onKeyDown(event: {
    key: string
    shiftKey: boolean
    nativeEvent: { isComposing: boolean; keyCode: number }
    preventDefault(): void
  }): void
}

function composer(text = code, busy = false, unconfirmed = false) {
  const onSend = vi.fn()
  let view = <></>
  // 里面用了 hook，只能在画的时候调用；画出来的同时留下那棵树，好去按它的键。
  function Probe() {
    view = FollowUpComposer({
      group: createMockGroupChatView(), members: mockGroupChatMembers, openFeatures: allFeatures,
      chosenIds: ['codex'], focusedId: null, draft: { text, attachments, unconfirmed }, inputRef: { current: null }, busy,
      onSend, onDraftChange: doNothing, onChosenChange: doNothing, onStopAll: doNothing, onUpload: doNothing, onDropFiles: doNothing, onPasteFiles: doNothing, onVoice: doNothing,
    })
    return view
  }
  const html = renderToStaticMarkup(<Probe />)
  const field = Children.toArray(view.props.children).find((child) => isValidElement(child) && (child.type === 'input' || child.type === 'textarea'))
  if (!isValidElement<Editor>(field)) throw new Error('Missing follow-up editor')
  const { onKeyDown } = field.props
  function enter({ shiftKey = false, isComposing = false, keyCode = 13 } = {}) {
    const preventDefault = vi.fn()
    onKeyDown({ key: 'Enter', shiftKey, nativeEvent: { isComposing, keyCode }, preventDefault })
    return preventDefault
  }
  return { html, onSend, enter }
}

describe('FollowUpComposer', () => {
  it('keeps a visible warning when the previous follow-up may have gone through', () => {
    const { html } = composer('改过的字', false, true)
    expect(html).toContain('上次追问可能已发出')
    expect(html).toContain('修改后再发会作为新问题')
    expect(composer().html).not.toContain('上次追问可能已发出')
  })

  it('shows the entire multiline draft in an editable text area', () => {
    const { html } = composer()
    expect(html.match(/<textarea\b[^>]*>(.*?)<\/textarea>/s)?.[1]).toBe(code)
    expect(html).toContain('aria-label="语音输入"')
  })

  it('sends code with its indentation, line breaks and attachments on Enter', () => {
    const { enter, onSend } = composer()
    expect(enter()).toHaveBeenCalledOnce()
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ text: code, providerIds: ['codex'], references: [], attachments })
  })

  it.each([{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }])('leaves Enter to the editor or IME for %j', (keys) => {
    const { enter, onSend } = composer('换成蓝色')
    expect(enter(keys)).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })

  it.each([[' \n ', false], [code, true]] as const)('does not send or insert an extra line when not ready (%j, busy %s)', (text, busy) => {
    const { enter, onSend } = composer(text, busy)
    expect(enter()).toHaveBeenCalledOnce()
    expect(onSend).not.toHaveBeenCalled()
  })
})
