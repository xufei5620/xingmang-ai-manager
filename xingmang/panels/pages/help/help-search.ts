import type { DiagnosisIssue } from '../diagnosis/types'
import type { DiagnosisSummary, HelpArticle, HelpCategory, HelpContent, HelpView, SupportRequest } from './types'

function searchText(article: HelpArticle, categories: ReadonlyArray<HelpCategory>): string {
  const category = categories.find(({ id }) => id === article.categoryId)?.label ?? ''
  return `${article.title} ${article.keywords} ${category}`.toLowerCase()
}

/** 中文没有空格，“连不上网”要拆成“连不、不上、上网”两个字两个字地比。英文和数字整个比。 */
function pieces(word: string): ReadonlyArray<string> {
  if (/^[a-z0-9]+$/.test(word)) return [word]
  return Array.from({ length: Math.max(1, word.length - 1) }, (_, index) => word.slice(index, index + 2))
}

/** 先按整个词找；一条都没有时，留下最像的几条。有搜索词时不看分类，免得选过分类就搜不到。 */
export function findArticles({ categories, articles }: HelpContent, view: HelpView): ReadonlyArray<HelpArticle> {
  const words = view.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return view.categoryId === null ? articles : articles.filter(({ categoryId }) => categoryId === view.categoryId)
  const entries = articles.map((article) => ({ article, text: searchText(article, categories) }))
  // 客户常照着屏幕上的提示搜。正文也收进来，但别让顺带提到某按钮的文章排在专门的指南前面。
  const direct: HelpArticle[] = []
  const related: HelpArticle[] = []
  for (const { article, text } of entries) {
    const rest = words.filter((word) => !text.includes(word))
    if (rest.length === 0) direct.push(article)
    else {
      const body = article.steps.map(({ text, action }) => `${text} ${action?.label ?? ''}`).join(' ').toLowerCase()
      if (rest.every((word) => body.includes(word))) related.push(article)
    }
  }
  if (direct.length || related.length) return [...direct, ...related]
  const wanted = words.flatMap(pieces)
  const scored = entries.map(({ article, text }) => ({ article, score: wanted.filter((piece) => text.includes(piece)).length }))
  const best = Math.max(0, ...scored.map(({ score }) => score))
  return scored
    .filter(({ score }) => score >= Math.max(1, best * .6))
    .sort((left, right) => right.score - left.score)
    .map(({ article }) => article)
}

/** 查问题时先看这台电脑上是不是正有这个毛病。没在搜就不提，免得每次打开都像在报错。 */
export function findLocalIssue(diagnosis: DiagnosisSummary, query: string): DiagnosisIssue | undefined {
  const wanted = query.trim().toLowerCase()
  if (!wanted || diagnosis.status !== 'done') return undefined
  return diagnosis.issues.find(({ keywords }) => keywords.some((keyword) => {
    const known = keyword.toLowerCase()
    return known !== '' && (wanted.includes(known) || known.includes(wanted))
  }))
}

export function supportRequestFor(article: HelpArticle): SupportRequest {
  return { topic: article.supportTopic ?? 'problem', text: article.title }
}
