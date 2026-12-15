/**
 * 按需加载的那几页（业务页、创作、加速、视频剪辑）这份代码没读进来时抛的错。React.lazy 记住第一次读的结果，
 * 浏览器也记住这份文件没读成：出错页点「重新开始」只是再渲染一遍，还是同一个失败，只能关掉软件重开
 * （接手 #2375 第 4 件）。认得出是它，「重新开始」就重新加载整个界面，那时这几份文件会重新读。
 */
export class PageLoadError extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original))
    this.name = 'PageLoadError'
  }
}

/** 包一层 lazy 的读取函数：读不进来时换成 PageLoadError，出错页据此决定「重新开始」要不要重新加载界面。 */
export function loadPage<T>(load: () => Promise<T>): () => Promise<T> {
  return () => load().catch((cause: unknown) => { throw new PageLoadError(cause) })
}
