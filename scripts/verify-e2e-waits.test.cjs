const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const root = path.resolve(__dirname, '..')
const skipped = new Set(['node_modules', 'dist', 'dist-canvas', 'dist-electron', 'vendor'])

function listScripts(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (skipped.has(entry.name)) return []
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) return listScripts(target)
    return entry.isFile() && /\.(?:mjs|cjs|js|tsx?)$/.test(entry.name) ? [target] : []
  })
}

// Playwright 的 `page.waitForFunction` 只看判断函数当场返回的东西，不等 Promise。
// 传 async 函数进去，拿到的 Promise 永远算真，等于没等，用例就时好时坏。
test('no browser case waits on an async predicate, which Playwright never awaits', () => {
  const asyncPredicate = /\.waitForFunction\(\s*async\b/
  const offenders = ['e2e', 'src', 'xingmang', 'electron', 'canvas-v2', 'scripts']
    .flatMap((directory) => listScripts(path.join(root, directory)))
    .filter((file) => file !== __filename && asyncPredicate.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(root, file))
  assert.deepEqual(offenders, [], '让页面同步给出要看的状态，或在外面自己轮询 page.evaluate')
})
