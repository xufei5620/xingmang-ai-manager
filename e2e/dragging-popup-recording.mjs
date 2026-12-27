// 侧栏、顶栏、登录前的标题栏是拖窗口的地方。在它们里面弹出来的东西（提示、菜单、弹窗）会把整个窗口都变成拖窗口的地方，
// 点哪儿都没反应：Electron 45（Chromium 152）起 app-region 会传给子元素，也传给浏览器垫在弹出层底下、铺满窗口的
// ::backdrop，弹出层又排在所有东西后面，盖过按钮自己写的 no-drag。
// 测试用的 Chromium 不传，点击也不经过系统的拖动区判断，所以这里在每次弹出时按 Electron 的规矩自己往上找。
// 有两种写法会被记下来：弹出层自己还是拖动区；背板还画着（不管是拖还是不拖，都会盖住整个窗口：拖就点不动，不拖就拖不动窗口）。
// 该这么写：弹出层 `-webkit-app-region: no-drag`，它的 `::backdrop { display: none }`；或者不要画在拖动区里面。
export function recordDraggingPopups() {
  const found = []
  window.__v2DraggingPopups = found
  function region(element) {
    for (let node = element; node; node = node.parentElement) {
      const value = getComputedStyle(node).getPropertyValue('-webkit-app-region')
      if (value === 'drag' || value === 'no-drag') return value
    }
    return 'none'
  }
  function inspect(element) {
    const value = region(element)
    if (value === 'none') return
    const name = element.getAttribute('data-testid') || element.getAttribute('class') || element.tagName.toLowerCase()
    if (value === 'drag') found.push(`${name}: 弹出层自己是拖窗口的地方`)
    if (getComputedStyle(element, '::backdrop').display !== 'none') found.push(`${name}: 背板铺满窗口，按钮点不动或者窗口拖不动`)
  }
  for (const [owner, method] of [[HTMLElement.prototype, 'showPopover'], [HTMLDialogElement.prototype, 'showModal']]) {
    const show = owner[method]
    owner[method] = function (...args) {
      const result = show.apply(this, args)
      inspect(this)
      return result
    }
  }
}
