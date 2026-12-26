import type { PreviewPage, PreviewScenario } from './preview-page'

/** 一张画面只能登记一次，不然后写的会悄悄盖掉先写的，比对时比错对象。 */
export function collectScenarios(pages: Readonly<Record<string, PreviewPage>>): Readonly<Record<string, PreviewScenario>> {
  const collected: Record<string, PreviewScenario> = {}
  const owners = new Map<string, string>()
  for (const [file, { scenarios }] of Object.entries(pages)) {
    for (const [name, scenario] of Object.entries(scenarios)) {
      const owner = owners.get(name)
      if (owner !== undefined) throw new Error(`「${name}」在 ${owner} 和 ${file} 里都登记了`)
      owners.set(name, file)
      collected[name] = scenario
    }
  }
  return collected
}

/** `pages/` 里的文件自动收进来，加一页只新建文件，不用改这里。 */
export const previewPages = import.meta.glob<PreviewPage>('./pages/*.{ts,tsx}', { eager: true, import: 'default' })

/** 键是界面稿里的画面名，比对脚本按这个名字找到两边的同一张。 */
export const scenarios = collectScenarios(previewPages)

export function findPreviewPage(id: string): PreviewPage | undefined {
  return Object.values(previewPages).find((page) => page.id === id)
}

/** 设置弹窗左边点的是设置里的编号，那一页自己的编号可能跟别处的页面重名而另取了。 */
export function findSettingsPageId(section: string): string {
  return Object.values(previewPages).find(({ id, place, highlightId }) => place === 'settings' && (highlightId ?? id) === section)?.id ?? section
}
