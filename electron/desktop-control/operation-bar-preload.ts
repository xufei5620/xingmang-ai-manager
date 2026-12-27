import { ipcRenderer } from 'electron'
import type { OperationBarDrawing } from './operation-bar'

/**
 * 操作条窗口的预加载脚本：收一个消息口，把主进程算好的字和按钮画上去，点了哪个就把那个动作原样送回去。
 * 不往页面里放任何东西，页面里也没有脚本。沙箱脚本不能引本地的运行时模块（AGENTS.md 的 I7），上面只引类型。
 */
const operationBarChannel = 'xingmang-desktop-control:bar'
const settleMs = 500
const ringLength = 2 * Math.PI * 10

/** 一行单独放一块，放不下折下来的往里缩，靠最左边的只有操作条自己说的话。前面空着几格的，折下来的比它再多缩一格，见 `describeConfirmation`。 */
function drawLines(text: string): Element[] {
  return text.split('\n').map((line, index, lines) => {
    const drawn = document.createElement('p')
    drawn.textContent = index < lines.length - 1 ? `${line}\n` : line
    drawn.className = line.startsWith('\u3000\u3000') ? 'in2' : line.startsWith('\u3000') ? 'in1' : ''
    return drawn
  })
}

function drawBar(port: MessagePort): void {
  let shownKey = ''
  let shownAt = 0

  function find(id: string): Element {
    const element = document.getElementById(id)
    if (!element) throw new Error('操作条的页面不完整')
    return element
  }

  port.onmessage = ({ data }: MessageEvent<OperationBarDrawing>) => {
    const isNew = data.key !== shownKey
    if (isNew) shownAt = performance.now()
    shownKey = data.key
    find('bar').className = data.tone
    find('title').textContent = data.title
    find('detail').textContent = data.detail
    find('full').replaceChildren(...data.fullText === null ? [] : drawLines(data.fullText))
    if (isNew) find('full').scrollTop = 0
    find('share').setAttribute('stroke-dasharray', `${ringLength * data.share} ${ringLength}`)
    find('buttons').replaceChildren(...data.buttons.map(({ label, key, primary, settle, action }) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      if (primary) button.className = 'primary'
      if (key) button.append(Object.assign(document.createElement('kbd'), { textContent: key }))
      button.addEventListener('click', (event) => {
        // 只认真的点出来的，而且按钮要站住半秒。
        if (event.isTrusted && (!settle || performance.now() - shownAt >= settleMs)) port.postMessage(action)
      })
      return button
    }))
  }
}

ipcRenderer.once(operationBarChannel, (event) => {
  const [port] = event.ports
  if (port) drawBar(port)
})
