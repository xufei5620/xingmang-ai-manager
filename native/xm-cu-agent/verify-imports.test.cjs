'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { describe, it } = require('node:test')
const { allowedLibraries, readExecutable, verifyExecutable } = require('./verify-imports.cjs')

/** The built helper, when the job that built it says where it is. It is read here, never started. */
const helper = process.env.XINGMANG_CU_AGENT

describe('what the built helper asks the system for', () => {
  it('turns away files that are not a 64-bit Windows program', () => {
    assert.throws(() => verifyExecutable(Buffer.alloc(4_096)))
  })

  it('names every library, function and missing protection of a program that is not the helper', { skip: process.platform !== 'win32' }, () => {
    const node = readFileSync(process.execPath)
    const { imports } = readExecutable(node)
    assert.ok(imports.some(({ library, functions }) => library === 'kernel32.dll' && functions.includes('CreateProcessW')))
    const problems = verifyExecutable(node)
    for (const expected of ['多了一个系统库：ws2_32.dll', '不许用：CreateProcessW', '动鼠标键盘的入口应该正好一个', '会弹出一个黑窗口', '没有限定只从系统文件夹里找系统库']) {
      assert.ok(problems.includes(expected), expected)
    }
  })

  it('finds nothing wrong with the helper', { skip: !helper }, () => {
    const bytes = readFileSync(helper)
    assert.deepEqual(verifyExecutable(bytes), [])
    // A library that is no longer used comes off the list as well.
    assert.deepEqual([...new Set(readExecutable(bytes).imports.map(({ library }) => library))].sort(), allowedLibraries)
  })
})
