const megabyte = 1024 * 1024

function shorten(name: string): string {
  return name.length <= 60 ? name || '图片' : `${name.slice(0, 59)}…`
}

/** 页面自己收到的图，先看大小就知道用不了的。跟首页加附件时说的一样（electron/picked-file.ts）。 */
export function findPictureProblem({ name, size }: Pick<File, 'name' | 'size'>, maximumBytes: number): string | undefined {
  if (size === 0) return `“${shorten(name)}”是空文件，没有内容。`
  return size > maximumBytes ? `“${shorten(name)}”超过 ${maximumBytes / megabyte} MB，请更换较小的图片。` : undefined
}

export function describeUnreadablePicture(name: string): string {
  return `“${shorten(name)}”无法读取，可能已被移走、正被其他程序使用，或没有权限。`
}

/** 几张里有没加进来的：一张写原因，多张只写第一张的名字和张数。跟主进程里选文件时说的一样。 */
export function describeRefusedPictures(refused: readonly { readonly name: string; readonly reason: string }[]): string | undefined {
  if (refused.length === 0) return undefined
  return refused.length === 1 ? refused[0].reason : `“${shorten(refused[0].name)}”等 ${refused.length} 张打不开。`
}

/** 首页背景用的图。页面的安全设置不放行 blob:，换成 data:。只在这次打开时有效，不存盘。 */
export function readHeroPicture(file: File, maximumBytes: number): Promise<{ readonly url: string } | { readonly problem: string }> {
  const problem = file.type.startsWith('image/') ? findPictureProblem(file, maximumBytes) : `“${shorten(file.name)}”不是图片，请更换文件。`
  if (problem !== undefined) return Promise.resolve({ problem })
  return new Promise((resolve) => {
    const reader = new FileReader()
    const refuse = () => resolve({ problem: describeUnreadablePicture(file.name) })
    reader.onload = () => typeof reader.result === 'string' ? resolve({ url: reader.result }) : refuse()
    reader.onerror = refuse
    reader.readAsDataURL(file)
  })
}
