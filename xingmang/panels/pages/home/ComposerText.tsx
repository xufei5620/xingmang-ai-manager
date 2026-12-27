import { Component, createRef, type ChangeEvent, type ClipboardEvent, type CompositionEvent, type KeyboardEvent } from 'react'

interface ComposerTextProps {
  readonly text: string
  readonly prompt: string
  onTextChange(text: string): void
  onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void
  onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void
}

interface ComposerTextState {
  /** 正用输入法打字时框里的内容。没在打是 null。 */
  readonly composing: string | null
}

interface Caret {
  readonly value: string
  readonly start: number
  readonly end: number
  readonly direction: HTMLTextAreaElement['selectionDirection']
}

/** 打拼音的时候接到前面、框里还没显示的那一段。 */
export function findHeldFront(text: string, composing: string | null): string {
  return composing !== null && text.endsWith(composing) ? text.slice(0, text.length - composing.length) : ''
}

/** 框里的内容改了，连同还没显示的那一段一起是什么。 */
export function joinHeldFront(front: string, value: string): string {
  return front === '' || front.endsWith('\n') || value === '' ? `${front}${value}` : `${front}\n${value}`
}

/**
 * 首页那个输入框。上次没发的那句读回来时会接到客户正写着的字前面：光标留在他写到的地方；
 * 正用输入法打一个词的，等这个词打完再显示，不然词会被打断，字母和汉字混在一起。交出去的内容一直是全的。
 * 光标在改之前是哪，只有类组件问得到。
 */
export class ComposerText extends Component<ComposerTextProps, ComposerTextState> {
  state: ComposerTextState = { composing: null }
  private readonly box = createRef<HTMLTextAreaElement>()

  getSnapshotBeforeUpdate(): Caret | null {
    const { current } = this.box
    return current && { value: current.value, start: current.selectionStart, end: current.selectionEnd, direction: current.selectionDirection }
  }

  componentDidUpdate(_: ComposerTextProps, __: ComposerTextState, before: Caret | null) {
    const { current } = this.box
    if (!current || !before || current.value === before.value || !current.value.endsWith(before.value)) return
    const added = current.value.length - before.value.length
    current.setSelectionRange(before.start + added, before.end + added, before.direction)
  }

  private readonly change = ({ target: { value } }: ChangeEvent<HTMLTextAreaElement>) => {
    const { text, onTextChange } = this.props
    const { composing } = this.state
    if (composing !== null) this.setState({ composing: value })
    onTextChange(joinHeldFront(findHeldFront(text, composing), value))
  }

  private readonly startComposing = ({ currentTarget }: CompositionEvent<HTMLTextAreaElement>) => this.setState({ composing: currentTarget.value })
  private readonly stopComposing = () => this.setState({ composing: null })

  render() {
    const { text, prompt, onKeyDown, onPaste } = this.props
    const { composing } = this.state
    return (
      <textarea
        ref={this.box}
        value={findHeldFront(text, composing) === '' ? text : composing ?? text}
        placeholder={prompt}
        aria-label={prompt}
        onChange={this.change}
        onCompositionStart={this.startComposing}
        onCompositionEnd={this.stopComposing}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
    )
  }
}
