import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const root = path.join(__dirname, '..')
const newSettings = readFileSync(path.join(root, 'xingmang/panels/app/settings.ts'), 'utf8')

/** 1.0 里真有的页名和按钮名。 */
export interface NewInterfaceNames {
  /** 直接看得见的字。 */
  readonly visible: ReadonlySet<string>
  /** 图标按钮的名字，字要把鼠标停上去才有。 */
  readonly onIcon: ReadonlySet<string>
}

/** 话里提到的一个名字。`iconOnly`：写成「…」（管理）的，说的是只画着“…”的那颗按钮，名字是“管理”。 */
export interface SpokenName {
  readonly name: string
  readonly iconOnly: boolean
}

export interface QuotedName extends SpokenName {
  /** `electron/` 下的位置，用 `/` 分隔。 */
  readonly file: string
  readonly line: number
  /** 名字所在的整段字。 */
  readonly sentence: string
}

export function spokenNames(text: string): SpokenName[] {
  return [...text.matchAll(/「([^」]+)」(?=(?:（([^（）]+)）)?)/g)].map(([, name, onHover]) => name === '…' && onHover ? { name: onHover, iconOnly: true } : { name: name!, iconOnly: false })
}

export function isInNewInterface({ name, iconOnly }: SpokenName, names: NewInterfaceNames): boolean {
  if (name.startsWith('设置 › ')) return newSettings.includes(`label: '${name.slice('设置 › '.length)}'`)
  return iconOnly ? names.onIcon.has(name) : names.visible.has(name)
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

function codeFiles(pattern: string): string[] {
  return globSync(pattern, { cwd: root }).map((file) => file.replaceAll('\\', '/')).filter((file) => !/\.test(?:-support)?\.tsx?$/.test(file)).sort()
}

/** 这段字写在哪个标签的哪个属性上；不是属性就是 null。 */
function attributeOf(node: ts.Node): { tag: string; name: string } | null {
  let current: ts.Node = node
  while (current.parent && (ts.isJsxExpression(current.parent) || ts.isConditionalExpression(current.parent) || ts.isParenthesizedExpression(current.parent) || ts.isBinaryExpression(current.parent))) current = current.parent
  const attribute = current.parent
  if (!attribute || !ts.isJsxAttribute(attribute)) return null
  return { tag: attribute.parent.parent.tagName.getText(), name: attribute.name.getText() }
}

export function readNewInterfaceNames(): NewInterfaceNames {
  const visible = new Set<string>()
  const hovered = new Set<string>()
  for (const file of codeFiles('xingmang/**/*.{ts,tsx}').filter((name) => !/fixtures|mocks|\/preview\//.test(name))) {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node)) {
        const attribute = attributeOf(node)
        const onHover = attribute !== null && (attribute.name === 'aria-label' || (/^(?:[a-z]|IconButton$)/.test(attribute.tag) && /^(?:title|label)$/.test(attribute.name)))
        const text = node.text.trim()
        if (text) (onHover ? hovered : visible).add(text)
      }
      ts.forEachChild(node, visit)
    }
    visit(parse(file))
  }
  return { visible, onIcon: hovered }
}

/** 只写进运行日志的字，客户看不到。 */
function isLogged(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isCallExpression(current) && /(?:^|[.?])(?:log|exception)$/.test(current.expression.getText())) return true
    if (ts.isBlock(current)) return false
  }
  return false
}

/** 主进程写给客户的字里，所有带「」的名字。整个名字都是运行时拼的，这里看不出来，不算。 */
export function readQuotedNames(): QuotedName[] {
  return codeFiles('electron/**/*.ts').filter((file) => file !== 'electron/ui-page-names.ts' && !file.startsWith('electron/ui-bridge/')).flatMap((file) => {
    const found: QuotedName[] = []
    const visit = (node: ts.Node): void => {
      const whole = ts.isTemplateExpression(node)
      if (whole || ts.isStringLiteralLike(node)) {
        const sentence = whole ? node.getText().slice(1, -1) : node.text
        const names = spokenNames(sentence).filter(({ name }) => !/^\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}$/.test(name))
        if (names.length > 0 && !isLogged(node)) {
          const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1
          for (const spoken of names) found.push({ ...spoken, file: file.slice('electron/'.length), line, sentence })
        }
      }
      ts.forEachChild(node, visit)
    }
    const source = readFileSync(path.join(root, file), 'utf8')
    // 只有注释里才有「」的不用细看，省一半时间。
    if (/^(?!\s*(?:\/\/|\/?\*)).*「/m.test(source)) visit(parse(file))
    return found
  })
}
