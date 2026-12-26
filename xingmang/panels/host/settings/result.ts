import type { UiResult } from '../../../core/common'

/** 写法跟 `core/common` 的 `uiOk` 一样；正式界面只许从 `core/` 引类型，所以这里自己有一份。 */
export function uiOk<TData>(data: TData): UiResult<TData, never> {
  return { ok: true, data }
}
