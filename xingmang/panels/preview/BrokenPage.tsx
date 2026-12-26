class SamplePageError extends Error {}

/** 示例里的坏页面：真的抛一次错，看左侧栏还在不在。 */
export function BrokenPage(): never {
  throw new SamplePageError('这一页画不出来（示例）')
}

/** 上面那个错是故意的，不算报错；别的照常写出来，比对时算没通过。 */
export function reportCaughtError(error: unknown) {
  if (!(error instanceof SamplePageError)) console.error(error)
}
