// 一时读不了：文件夹正被别的程序占着、一下子打开的文件太多。等一下再读多半就好了。
const transientReadErrorCodes = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'EAGAIN'])
const transientReadRetryDelaysMs = [100, 400]
// 读的时候正好被删掉了（工具自己清理旧记录、客户删了一个项目文件夹）：本来就不该列，不算没读出来。
export const goneReadErrorCodes = new Set(['ENOENT', 'ENOTDIR'])

export function readErrorCode(error: unknown): string {
  return error instanceof Error ? String((error as NodeJS.ErrnoException).code ?? '') : ''
}

export async function retryTransientRead<T>(read: () => Promise<T>): Promise<T> {
  for (const delay of transientReadRetryDelaysMs) {
    try {
      return await read()
    } catch (error) {
      if (!transientReadErrorCodes.has(readErrorCode(error))) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return read()
}
