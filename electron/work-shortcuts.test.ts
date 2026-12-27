import { describe, expect, it } from 'vitest'
import { readWorkShortcut } from './work-shortcuts'

type KeyInput = Parameters<typeof readWorkShortcut>[0]

function press(key: string, held: Partial<KeyInput> = {}): KeyInput {
  return { type: 'keyDown', key, control: false, meta: false, alt: false, shift: false, isComposing: false, ...held }
}

describe('shortcuts taken out of a work', () => {
  it('knows the four of the app over a picture or a video, on every system', () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect([press(',', { control: true }), press('k', { control: true }), press('K', { control: true }), press('F1'), press('ArrowLeft', { alt: true })].map((input) => readWorkShortcut(input, platform, 'image')))
        .toEqual(['settings', 'search', 'search', 'help', 'back'])
    }
    expect([press(',', { meta: true }), press('k', { meta: true }), press('F1'), press('[', { meta: true })].map((input) => readWorkShortcut(input, 'darwin', 'video')))
      .toEqual(['settings', 'search', 'help', 'back'])
  })

  it('takes only the two that come up over a web page, so nothing typed into it is lost', () => {
    // 帮助、返回会离开这一页、把作品关掉。F1 紧挨着 Esc，容易碰到。
    expect([press(',', { control: true }), press('k', { control: true }), press('F1'), press('ArrowLeft', { alt: true })].map((input) => readWorkShortcut(input, 'win32', 'web'))).toEqual(['settings', 'search', null, null])
    expect([press(',', { meta: true }), press('k', { meta: true }), press('F1'), press('[', { meta: true })].map((input) => readWorkShortcut(input, 'darwin', 'web'))).toEqual(['settings', 'search', null, null])
  })

  it('leaves every other key to the page', () => {
    const forPage = [
      press(','), press('k'), press('a', { control: true }), press('c', { control: true }), press('v', { control: true }), press('z', { control: true }), press('s', { control: true }), press('p', { control: true }),
      // 在网页里打字的人按到新建对话，不能把他带走。
      press('n', { control: true }), press('n', { meta: true }), press('Escape'), press('Tab'), press('Enter'), press('ArrowLeft'), press('ArrowLeft', { control: true }),
      press(',', { control: true, shift: true }), press('k', { control: true, alt: true }), press(',', { control: true, meta: true }), press('F1', { control: true }), press('F1', { shift: true }), press('ArrowLeft', { alt: true, shift: true }), press('[', { control: true }),
    ]
    for (const input of forPage) expect(readWorkShortcut(input, 'win32', 'web'), JSON.stringify(input)).toBeNull()
    for (const input of [press(',', { control: true }), press('k', { control: true }), press('ArrowLeft', { alt: true }), press('ArrowLeft', { meta: true })]) expect(readWorkShortcut(input, 'darwin', 'video'), JSON.stringify(input)).toBeNull()
  })

  it('leaves the keys to the input method while a word is being picked, and counts a press once', () => {
    expect(readWorkShortcut(press(',', { control: true, isComposing: true }), 'win32', 'web')).toBeNull()
    expect(readWorkShortcut(press('Process', { control: true }), 'win32', 'web')).toBeNull()
    for (const type of ['keyUp', 'char', 'rawKeyDown'] as const) expect(readWorkShortcut(press(',', { control: true, type } as Partial<KeyInput>), 'win32', 'web')).toBeNull()
  })
})
