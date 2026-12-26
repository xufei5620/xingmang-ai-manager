/** 从主程序读来的东西：正在读、没读到、读到了，三种分开。没读到不能当成“一项都没有”。 */
export type LoadState<TData> =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly message?: string }
  | { readonly status: 'ready'; readonly data: TData }
