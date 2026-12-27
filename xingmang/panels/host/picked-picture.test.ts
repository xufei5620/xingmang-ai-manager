import { describe, expect, it } from 'vitest'
import { findPictureProblem, readHeroPicture } from './picked-picture'

const limit = 10 * 1024 * 1024

function fileOf(name: string, type: string, size: number): File {
  const file = new File(size ? ['x'] : [], name, { type })
  Object.defineProperty(file, 'size', { value: size })
  return file
}

describe('a picture the customer chose', () => {
  it('says what is wrong with it one thing at a time', () => {
    expect(findPictureProblem({ name: 'a.png', size: 1 }, limit)).toBeUndefined()
    expect(findPictureProblem({ name: 'a.png', size: limit }, limit)).toBeUndefined()
    expect(findPictureProblem({ name: 'a.png', size: 0 }, limit)).toBe('“a.png”是空文件，没有内容。')
    expect(findPictureProblem({ name: 'a.png', size: limit + 1 }, limit)).toBe('“a.png”超过 10 MB，请更换较小的图片。')
    expect(findPictureProblem({ name: 'x'.repeat(200), size: 0 }, limit)).toBe(`“${'x'.repeat(59)}…”是空文件，没有内容。`)
  })

  // 空文件以前会被当成好图，首页背景变成一片空白。
  it('does not take an empty, oversized or other file as the home background', async () => {
    expect(await readHeroPicture(fileOf('a.png', 'image/png', 0), limit)).toEqual({ problem: '“a.png”是空文件，没有内容。' })
    expect(await readHeroPicture(fileOf('a.png', 'image/png', limit + 1), limit)).toEqual({ problem: '“a.png”超过 10 MB，请更换较小的图片。' })
    expect(await readHeroPicture(fileOf('a.txt', 'text/plain', 3), limit)).toEqual({ problem: '“a.txt”不是图片，请更换文件。' })
  })
})
