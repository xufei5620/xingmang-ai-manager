import { BackButton } from '../../ui/BackButton'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { PageEmpty } from '../shared/PageStatus'
import { useHostActions } from '../shared/use-host-actions'
import { supportRequestFor } from './help-search'
import { LocalIssueCard, useIssueFix } from './LocalIssueCard'
import type { HelpArticlePageProps } from './types'
import './help.css'

/** 一篇：左边是同类问题，右边是步骤，每一步能直接点过去。 */
export function HelpArticlePage(props: HelpArticlePageProps) {
  const { articles, categories, diagnosis, solvedArticleIds, onMarkSolved, onNotify } = props
  const actions = useHostActions(`${props.sessionRevision}:${props.articleId}`)
  const { fix, isFixing } = useIssueFix(props)
  const article = articles.find(({ id }) => id === props.articleId)
  const header = <header className="xm-page-header with-back">{props.back && <BackButton {...props.back} />}</header>
  if (!article) {
    return (
      <div className="page-surface help-article-page">
        {header}
        <div className="help-article-missing"><PageEmpty title="没有找到这个问题" imageHeight={130} /></div>
      </div>
    )
  }
  const matches = ({ id }: { id: string }) => article.issueIds?.includes(id)
  const issue = diagnosis.status === 'done' ? diagnosis.issues.find(matches) : undefined
  const fixed = diagnosis.status === 'done' && !issue ? diagnosis.fixed.find(matches) : undefined
  const category = categories.find(({ id }) => id === article.categoryId)

  async function markSolved(save: NonNullable<HelpArticlePageProps['onMarkSolved']>, articleId: string) {
    const result = await actions.run('solved', () => save(articleId), '反馈没有提交成功，请重试')
    if (result && !result.ok) onNotify({ text: result.message })
  }

  return (
    <div className="page-surface help-article-page">
      {header}
      <nav className="help-siblings" aria-label={category?.label ?? '同类问题'}>
        <ScrollArea>
          <div className="help-siblings-title">{category?.label}</div>
          {articles.filter(({ categoryId }) => categoryId === article.categoryId).map(({ id, title }) => (
            <button key={id} type="button" className={classNames(id === article.id && 'current')} aria-current={id === article.id ? 'page' : undefined} onClick={() => props.onOpenArticle(id)}>
              <span className="xm-nowrap">{title}</span>
            </button>
          ))}
        </ScrollArea>
      </nav>
      <div className="help-article">
        <ScrollArea key={article.id}>
          <article>
            <h1>{article.title}</h1>
            {issue && <LocalIssueCard issue={issue} fixing={isFixing(issue.id)} onFix={() => void fix(issue)} onOpenDiagnosis={props.onOpenDiagnosis} />}
            {fixed && <div className="page-card help-local-issue fixed" role="status"><span className="help-local-icon"><Icon name="circle-check" size={21} /></span><div><b>{fixed.label}</b></div></div>}
            <ol className="help-steps">
              {article.steps.map(({ text, action }, index) => (
                <li key={text}>
                  <i aria-hidden="true">{index + 1}</i>
                  <div>
                    <p>{text}</p>
                    {action && <Button onClick={() => action.target === 'support' ? props.onContactSupport(supportRequestFor(article)) : props.onOpenTarget(action.target, article.id)}>{action.label}</Button>}
                  </div>
                </li>
              ))}
            </ol>
            <div className="help-feedback">
              {solvedArticleIds.includes(article.id) ? <span className="help-thanks" role="status"><Icon name="circle-check" size={18} />感谢反馈</span> : (
                <>
                  <span>{onMarkSolved ? '是否已解决？' : '仍未解决？'}</span>
                  {onMarkSolved && <Button disabled={actions.isBusy('solved')} onClick={() => void markSolved(onMarkSolved, article.id)}>已解决</Button>}
                  <Button onClick={() => props.onContactSupport(supportRequestFor(article))}>{onMarkSolved ? '未解决，联系客服' : '联系客服'}</Button>
                </>
              )}
            </div>
          </article>
        </ScrollArea>
      </div>
    </div>
  )
}
