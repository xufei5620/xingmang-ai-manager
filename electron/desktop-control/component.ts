/**
 * 会看屏幕、动鼠标键盘的那个单独的程序（助手）在不在、怎么下载。Windows 上客户打开时才下载，
 * Mac 上随包带着。程序在 native/xm-cu-agent；签名清单和下载还没有写，这里先只有接口（docs/1.0/20 第 10 节）。
 */

export type DesktopComponentStatus =
  /** 这一版还没有放出来。 */
  | 'unavailable'
  | 'absent'
  | 'ready'

export interface DesktopComponentPermissions {
  readonly accessibility: boolean
  readonly screenRecording: boolean
}

export interface DesktopComponent {
  /** 在不在、是不是原来那一份：文件在客户自己的文件夹里，每次都重新核，被换掉的当没有。 */
  check(): Promise<DesktopComponentStatus>
  /** 下载多大，例如“18 MB”。 */
  readonly sizeLabel: string
  /** `percent` 是 0 到 100 的整数。叫停就抛错。 */
  download(onProgress: (percent: number) => void, signal: AbortSignal): Promise<void>
  /** Mac 才有这两项，别的系统给 null。 */
  readPermissions(): Promise<DesktopComponentPermissions | null>
  /**
   * 要起的那个程序，写全的位置。每起一次叫一次，叫的时候把文件重新核一遍再给；不是原来那一份、没下载过都抛错。
   */
  executablePath(): Promise<string>
}

export function createUnreleasedComponent(): DesktopComponent {
  return {
    check: async () => 'unavailable',
    sizeLabel: '',
    download: async () => { throw new Error('电脑操控的组件还没有放出来') },
    readPermissions: async () => null,
    executablePath: async () => { throw new Error('电脑操控的组件还没有放出来') },
  }
}
