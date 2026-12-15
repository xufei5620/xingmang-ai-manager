import { describe, expect, it } from 'vitest'
import { failureBoundaryStateFor } from './FailureBoundary'
import { PageLoadError, loadPage } from './page-load'

// 接手 #2375 第 4 件：按需加载的那几页没读进来，出错页「重新开始」以前只是再渲染一遍，还是同一个失败。
describe('pages loaded on demand', () => {
  it('passes a page through once its code is read', async () => {
    const page = { default: 'BusinessPage' }
    await expect(loadPage(async () => page)()).resolves.toBe(page)
  })
  it('marks a page whose code could not be read, keeping what the browser said', async () => {
    const cause = new TypeError('Failed to fetch dynamically imported module: xingmang://app/assets/pages-business.js')
    const failure = await loadPage(async () => { throw cause })().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(PageLoadError)
    expect(failure).toMatchObject({ message: cause.message, original: cause })
  })
  it('reloads the interface on retry only after such a failure', () => {
    expect(failureBoundaryStateFor(new PageLoadError(new Error('Failed to fetch')))).toEqual({ failed: true, reload: true })
    expect(failureBoundaryStateFor(new TypeError("Cannot read properties of undefined (reading 'map')"))).toEqual({ failed: true, reload: false })
  })
})
