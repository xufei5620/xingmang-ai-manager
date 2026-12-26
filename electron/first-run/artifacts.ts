import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoReparseComponents, assertSafeDataFile } from '../safe-local-data'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import type {
  FirstRunArtifactRef,
  FirstRunErrorCode,
  FirstRunOpenArtifactAction,
  FirstRunOpenArtifactInput,
  FirstRunOpenArtifactResult,
} from '../ui-bridge/core/first-run-contract'

const label = '成果文件'
const maximumArtifacts = 500

/** 双击就会运行、或者会带着别的东西运行的，一律改成在文件夹里选中，由客户自己核对。 */
const runnableExtensions = new Set([
  '.exe', '.com', '.scr', '.pif', '.msi', '.msp', '.msix', '.msixbundle', '.appx', '.appxbundle', '.appinstaller',
  '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.ps1xml', '.vb', '.vbs', '.vbe', '.js', '.jse', '.mjs', '.cjs', '.ws', '.wsf', '.wsc', '.wsh', '.hta',
  '.lnk', '.url', '.website', '.reg', '.inf', '.cpl', '.msc', '.dll', '.ocx', '.sys', '.gadget', '.application', '.appref-ms',
  '.chm', '.hlp', '.library-ms', '.search-ms', '.settingcontent-ms', '.diagcab', '.jar', '.jnlp', '.py', '.pyw', '.pyz', '.pyzw', '.rb', '.pl', '.php',
  '.docm', '.dotm', '.xlsm', '.xltm', '.xlam', '.xll', '.pptm', '.potm', '.ppsm', '.ppam', '.iso', '.img', '.vhd', '.vhdx',
  '.sh', '.bash', '.zsh', '.fish', '.csh', '.ksh', '.command', '.tool', '.app', '.pkg', '.mpkg', '.dmg', '.scpt', '.scptd', '.applescript',
  '.workflow', '.action', '.terminal', '.webloc', '.fileloc', '.inetloc', '.mobileconfig', '.desktop', '.run', '.bin', '.appimage', '.deb', '.rpm', '.snap', '.flatpakref',
])

export interface FirstRunArtifactInput {
  readonly conversationId: string
  readonly kind: FirstRunArtifactRef['kind']
  readonly changeType: FirstRunArtifactRef['changeType']
  /** 客户选的文件夹或素材库根目录，只留在主进程。 */
  readonly rootDirectory: string
  readonly relativePath: string
}

export interface FirstRunArtifactShell {
  openPath(filePath: string): Promise<void>
  showItemInFolder(filePath: string): void | Promise<void>
}

export interface FirstRunArtifacts {
  register(lease: UiAccountLease, input: FirstRunArtifactInput): FirstRunArtifactRef
  list(lease: UiAccountLease): FirstRunArtifactRef[]
  open(
    lease: UiAccountLease,
    input: FirstRunOpenArtifactInput,
    isCurrent: () => boolean,
  ): Promise<UiResult<FirstRunOpenArtifactResult, FirstRunErrorCode>>
}

interface StoredArtifact {
  readonly ref: FirstRunArtifactRef
  readonly siteId: UiAccountLease['siteId']
  readonly userId: number
  readonly rootDirectory: string
  readonly filePath: string
}

function failure(code: FirstRunErrorCode, customerMessage: string): UiResult<never, FirstRunErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable: false, actionHint: 'none' } }
}

export function isRunnableFileName(fileName: string): boolean {
  // Windows 打开文件时会丢掉末尾的点和空格，「报表.bat.」照样按 .bat 运行。
  const name = fileName.replace(/[. ]+$/, '').toLowerCase()
  return runnableExtensions.has(path.extname(name))
}

function resolveInside(rootDirectory: string, relativePath: string): { root: string; filePath: string; segments: string[] } {
  if (!path.isAbsolute(rootDirectory) || path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) {
    throw new Error('成果文件位置无效。')
  }
  const segments = relativePath.split(/[\\/]/)
  // 冒号在 Windows 上是盘符或文件的附加数据流，两种都不是一个普通的成果文件。
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || /[:\u0000-\u001f]/.test(segment))) {
    throw new Error('成果文件位置无效。')
  }
  const root = path.resolve(rootDirectory)
  return { root, filePath: path.join(root, ...segments), segments }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function createFirstRunArtifacts(shell: FirstRunArtifactShell): FirstRunArtifacts {
  const artifacts = new Map<string, StoredArtifact>()

  function register(lease: UiAccountLease, input: FirstRunArtifactInput): FirstRunArtifactRef {
    const { root, filePath, segments } = resolveInside(input.rootDirectory, input.relativePath)
    const displayName = segments[segments.length - 1]
    const ref: FirstRunArtifactRef = {
      fileRefId: `file-${randomUUID()}`,
      conversationId: input.conversationId,
      kind: input.kind,
      displayName,
      relativeLocationLabel: [path.basename(root), ...segments.slice(0, -1)].filter(Boolean).join(' / '),
      changeType: input.changeType,
      isExecutableScript: isRunnableFileName(displayName),
    }
    // 同一个文件改了又改只留最后一条，编号跟着换新，旧编号随即作废。
    for (const [id, stored] of artifacts) {
      if (stored.filePath === filePath && stored.ref.conversationId === input.conversationId
        && stored.siteId === lease.siteId && stored.userId === lease.userId) artifacts.delete(id)
    }
    artifacts.set(ref.fileRefId, { ref, siteId: lease.siteId, userId: lease.userId, rootDirectory: root, filePath })
    while (artifacts.size > maximumArtifacts) artifacts.delete(artifacts.keys().next().value as string)
    return ref
  }

  function runsWhenOpened(filePath: string): boolean {
    if (isRunnableFileName(path.basename(filePath))) return true
    // Mac 和 Linux 上没有扩展名、带执行位的文件，双击也会直接跑起来。
    return process.platform !== 'win32' && (fs.lstatSync(filePath).mode & 0o111) !== 0
  }

  function opened(ref: FirstRunArtifactRef, executedAction: FirstRunOpenArtifactAction, downgraded: boolean): UiResult<FirstRunOpenArtifactResult, FirstRunErrorCode> {
    return {
      ok: true,
      data: {
        opened: true,
        fileRefId: ref.fileRefId,
        executedAction,
        downgradedToReveal: downgraded,
        customerMessage: downgraded ? '该文件可以直接运行，已在文件夹中选中，请核对后再打开。' : '',
      },
    }
  }

  return {
    register,
    list(lease) {
      return [...artifacts.values()]
        .filter((stored) => stored.siteId === lease.siteId && stored.userId === lease.userId)
        .map((stored) => ({ ...stored.ref }))
    },
    async open(lease, input, isCurrent) {
      const stored = artifacts.get(input.fileRefId)
      if (!stored || stored.ref.conversationId !== input.conversationId
        || stored.siteId !== lease.siteId || stored.userId !== lease.userId) {
        return failure('ARTIFACT_NOT_FOUND', '未找到该文件的记录。')
      }
      let present: boolean
      try {
        // 每次打开都重查：登记以后文件夹里可能被放进了指向别处的链接（I8）。
        assertNoReparseComponents(stored.rootDirectory, label)
        present = assertSafeDataFile(stored.filePath, label)
      } catch (error) {
        if (!isMissing(error)) return failure('ARTIFACT_UNSAFE_LINK', '文件位置包含指向别处的链接，未打开。')
        present = false
      }
      if (!present) {
        const folder = path.dirname(stored.filePath)
        if (input.action !== 'reveal-in-folder' || !fs.existsSync(folder)) {
          return failure('ARTIFACT_NOT_FOUND', '文件已不在原位置，可能已被移动或删除。')
        }
        await shell.showItemInFolder(folder)
        return opened(stored.ref, 'reveal-in-folder', false)
      }
      const downgraded = input.action === 'open-file' && runsWhenOpened(stored.filePath)
      if (!isCurrent()) return failure('ACCOUNT_SWITCHED', '账号已切换，请重试。')
      try {
        if (input.action === 'open-file' && !downgraded) {
          await shell.openPath(stored.filePath)
          return opened(stored.ref, 'open-file', false)
        }
        await shell.showItemInFolder(stored.filePath)
        return opened(stored.ref, 'reveal-in-folder', downgraded)
      } catch {
        // 系统那句原话可能带完整路径，不往界面传。
        return failure('SERVER_ERROR', '无法打开该文件，请在文件夹中查看。')
      }
    },
  }
}
