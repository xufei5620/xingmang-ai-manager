import os from 'node:os'
import path from 'node:path'
import { readDiskSpace, tightestDiskSpace, type DiskSpaceReading } from '../disk-space'
import { resolveSharedToolInstallBoard, type ToolInstallBoard } from '../tool-install-board'
import type { UiDomainEnvironment } from './ui-domains/types'

/** 首页和「AI 智能体」合用的那份安装进度。哪一页先建都行，后建的拿到同一份。 */
export function resolveToolInstalls(environment: Pick<UiDomainEnvironment, 'systemService' | 'userDataDirectory' | 'runtimeLog'>): ToolInstallBoard {
  return resolveSharedToolInstallBoard(environment.systemService, {
    filePath: path.join(environment.userDataDirectory, 'first-run', 'unfinished-installs.json'),
    onWriteFailure: (error) => environment.runtimeLog.exception('main', 'tool_installs.save_failed', error),
  })
}

/** 装工具要用到的两处里最紧的那块盘。 */
export async function readInstallDiskSpace(userDataDirectory: string): Promise<DiskSpaceReading | null> {
  return tightestDiskSpace(await Promise.all([os.tmpdir(), userDataDirectory].map((target) => readDiskSpace(target))))
}

/** 要退出了：这时候停下来的算没装完，记下来，下次打开告诉客户。 */
export function closeToolInstalls(installs: ToolInstallBoard): Promise<void> {
  installs.close()
  return installs.whenSaved()
}
