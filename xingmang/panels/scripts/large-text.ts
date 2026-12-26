/** 比这大的已经是标题，再放大只会把一行撑成两行。 */
const largestScaled = 20

const pixels = /(?<![\w.-])(\d+(?:\.\d+)?)px/

/** 字号里的像素后面加上 `--text-extra`；`font` 这种合写的只动最前面的字号，斜杠后面的行高不动。 */
export function scaleFontSize(value: string): string {
  const match = pixels.exec(value)
  if (!match || Number(match[1]) > largestScaled) return value
  const before = value.slice(0, match.index)
  // clamp、min 这类会随窗口变的都是大标题。
  if (before.includes('(')) return value
  return `${before}calc(${match[0]} + var(--text-extra, 0px))${value.slice(match.index + match[0].length)}`
}

/** postcss 里用到的那一点，不为它多引一个包。 */
interface StyleRoot {
  walkDecls(name: RegExp, visit: (declaration: { value: string }) => void): void
}

/**
 * “大字模式”：打包时给每个字号加上一个平时为 0 的量，打开以后小字一起大一截，标题、图标和留白不变。
 * 写样式的人照常写 `font-size: 14px`，不用记着这件事，以后新加的页面也一样有效。
 */
export function largeTextPlugin() {
  return {
    postcssPlugin: 'xingmang-large-text',
    Once(root: StyleRoot) {
      root.walkDecls(/^font(-size)?$/, (declaration) => {
        declaration.value = scaleFontSize(declaration.value)
      })
    },
  }
}
