// 从 lucide-static 生成 ui/icon-data.ts。图标是界面稿定稿时的版本，跟仓库里 lucide-react 的版本
// 画法不一样，直接换过去会有三十多个图标变样，所以把用到的这些单独存一份。
// 用法：node scripts/generate-icons.mjs <lucide-static 目录> <图标名列表文件>
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const [, , packageDirectory, namesFile] = process.argv
if (!packageDirectory || !namesFile) throw new Error('需要 lucide-static 目录和图标名列表文件')

const { version } = JSON.parse(fs.readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'))
const names = [...new Set(fs.readFileSync(namesFile, 'utf8').split(/\s+/).filter(Boolean))].sort()

function readShapes(name) {
  const svg = fs.readFileSync(path.join(packageDirectory, 'icons', `${name}.svg`), 'utf8')
  const body = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>[\s\S]*$/, '')
  return [...body.matchAll(/<([a-z]+)([^>]*?)\/?>/g)].map(([, tag, attributes]) => [
    tag,
    Object.fromEntries([...attributes.matchAll(/([a-z-]+[0-9]?)="([^"]*)"/g)].map(([, key, value]) => [key, value])),
  ])
}

function literal(value) {
  return `'${value.replace(/'/g, "\\'")}'`
}

const lines = names.map((name) => {
  const shapes = readShapes(name).map(([tag, attributes]) => {
    const entries = Object.entries(attributes).map(([key, value]) => `${key}: ${literal(value)}`).join(', ')
    return `[${literal(tag)}, { ${entries} }]`
  })
  return `  ${literal(name)}: [${shapes.join(', ')}],`
})

const output = `// 由 scripts/generate-icons.mjs 从 lucide-static ${version}（ISC 许可）生成，不要手改。
export type IconShape = readonly [tag: string, attributes: Readonly<Record<string, string>>]

export const iconData = {
${lines.join('\n')}
} as const satisfies Readonly<Record<string, readonly IconShape[]>>

export type IconName = keyof typeof iconData
`
fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'icon-data.ts'), output)
console.log(`${names.length} icons, lucide-static ${version}`)
