import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// Electron 自带的 fs.rmSync 带 recursive 时，在 Windows 上会顺着里面的联接走，把联接指向的文件夹也删空；
// fs.promises.rm 只删联接本身。文件夹里可能有客户放的东西，新代码一律用 fs.promises.rm 或 remove-tree.ts。
// 下面是定这条规矩之前就有的几处，只许减少：改掉一处就把数字减一，减到 0 就删掉那一行。
const existingCalls: Readonly<Record<string, number>> = {
  'electron/acceleration-electron-profile.ts': 1,
  'electron/backups.ts': 4,
  'electron/codex-extensions.ts': 2,
  'electron/darwin-cli-staging.ts': 1,
  'electron/platform/entry.ts': 1,
  'electron/skill-import-snapshot.ts': 1,
}

const root = path.resolve(__dirname, '..')

function isRmSync(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression)) return expression.text === 'rmSync'
  return ts.isPropertyAccessExpression(expression) && expression.name.text === 'rmSync'
}

/** 选项不是当场写明的对象，或者里面有展开、带了 recursive，都算会删整个文件夹。 */
function mayRemoveTree(options: ts.Expression | undefined): boolean {
  if (!options) return false
  if (!ts.isObjectLiteralExpression(options)) return true
  return options.properties.some((property) => {
    if (ts.isSpreadAssignment(property)) return true
    if (property.name?.getText().replace(/['"]/g, '') !== 'recursive') return false
    return !(ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.FalseKeyword)
  })
}

function countRecursiveRmSync(fileName: string, content: string): number {
  if (!content.includes('rmSync')) return 0
  let count = 0
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && isRmSync(node.expression) && mayRemoveTree(node.arguments[1])) count += 1
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true))
  return count
}

function listSources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) return listSources(target)
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|test-support|test-fixture/.test(entry.name) ? [target] : []
  })
}

describe('recursive fs.rmSync in the main process', () => {
  it('recognizes every way of asking for a recursive removal', () => {
    expect(countRecursiveRmSync('a.ts', "fs.rmSync(target, { recursive: true })\nrmSync(target, {\n  force: true,\n  recursive: true,\n})")).toBe(2)
    expect(countRecursiveRmSync('a.ts', 'fs.rmSync(target, options)\nfs.rmSync(target, { recursive })\nfs.rmSync(target, { ...options })')).toBe(3)
    expect(countRecursiveRmSync('a.ts', 'fs.rmSync(target)\nfs.rmSync(target, { force: true })\nfs.rmSync(target, { recursive: false })')).toBe(0)
    expect(countRecursiveRmSync('a.ts', 'await fs.promises.rm(target, { recursive: true })')).toBe(0)
  })

  it('stays limited to the calls that were already there', () => {
    const found = Object.fromEntries(listSources(path.join(root, 'electron')).flatMap((file) => {
      const count = countRecursiveRmSync(file, fs.readFileSync(file, 'utf8'))
      return count > 0 ? [[path.relative(root, file).split(path.sep).join('/'), count]] : []
    }))
    expect(found).toEqual(existingCalls)
  })
})
