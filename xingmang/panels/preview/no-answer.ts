/**
 * 用例把 `<html data-no-answer>` 写上，示例页面的请求就都抛错，才试得到“没等到结果”那一下。
 * 界面稿里没有这样的画面，所以不能登记成一张。
 */
export function throwIfNoAnswer(): void {
  if (document.documentElement.dataset.noAnswer !== undefined) throw new Error('no answer')
}
