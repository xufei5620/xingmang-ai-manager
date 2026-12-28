import path from 'node:path'
import { app, clipboard, dialog, nativeImage, shell, type BrowserWindow } from 'electron'
import { readBoundedOwnedFile } from '../ai-asset-store'
import { readBoundedFilePrefix } from '../bounded-file'
import { readClipboardFilePaths, readClipboardPng } from '../clipboard-image'
import { isRunnableFileName } from '../first-run/artifacts'
import type { NativeChatServiceOptions } from '../native-chat/service'
import { writeAtomicSafeUtf8File } from '../safe-local-data'
import type { ChatAttachmentKind } from '../ui-bridge/core/chat-contract'
import { nativeChatImageCodec } from './ai-services'
import { createDomainExternalShell } from './ui-domains/external-shell'

const imageExtensions = ['png', 'jpg', 'jpeg', 'webp']
const textExtensions = ['txt', 'md', 'csv', 'json', 'log', 'xml', 'yaml', 'yml', 'html', 'css', 'js', 'ts', 'py', 'java', 'c', 'cpp', 'cs', 'go', 'rs', 'sql', 'ini', 'toml']

// Finder can open these bundles in addition to the apps and installers
// already covered by isRunnableFileName. A dot alone is not a package.
const macPackageExtensions = new Set([
  '.appex', '.bundle', '.framework', '.plugin', '.kext', '.xpc', '.prefpane', '.saver', '.qlgenerator',
])

/** 选文件框里能看见哪些。没列出来的文字文件，客户可以换成「所有文件」再选，合不合用由对话服务读过再说。 */
export function buildAttachmentFilters(kinds: readonly ChatAttachmentKind[]): Array<{ name: string; extensions: string[] }> {
  const images = kinds.includes('image')
  const text = kinds.includes('text')
  if (images && !text) return [{ name: '图片', extensions: imageExtensions }]
  return [
    { name: images ? '图片和文本文件' : '文本文件', extensions: [...(images ? imageExtensions : []), ...textExtensions] },
    { name: '所有文件', extensions: ['*'] },
  ]
}

/** 首页对话要用的系统对话框、文件管理器和剪贴板：加附件、导出对话、打开选好的文件夹。路径只在主进程里，不给界面。 */
export function createChatFileHost(
  parentWindow: () => BrowserWindow | null,
  environment: Parameters<typeof createDomainExternalShell>[0] = {
    platform: process.platform, windowsExecution: { mode: 'trusted-only', highIntegrity: true },
  },
): Required<Pick<NativeChatServiceOptions, 'attachments' | 'saveExport' | 'chooseFolder' | 'openFolder' | 'openFile' | 'revealFile'>> {
  // The CLI execution mode alone does not establish the integrity of this process.
  const externalShell = createDomainExternalShell(environment)
  return {
    async chooseFolder(confirmWorkspace) {
      const title = '请确认这段对话原来的默认工作目录'
      const options: Electron.OpenDialogOptions = confirmWorkspace
        ? { title, message: title, buttonLabel: '确认工作目录', defaultPath: confirmWorkspace, properties: ['openDirectory'] }
        : { title: '选择工作文件夹', properties: ['openDirectory', 'createDirectory'] }
      const parent = parentWindow()
      const result = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options))
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    async openFolder(directory) {
      if (environment.platform === 'darwin' &&
          (isRunnableFileName(directory) || macPackageExtensions.has(path.extname(directory).toLowerCase()))) {
        shell.showItemInFolder(directory)
      } else await externalShell.openPath(directory)
    },
    openFile: file => externalShell.openPath(file),
    revealFile: file => shell.showItemInFolder(file),
    attachments: {
      codec: nativeChatImageCodec,
      async inspectFile(filePath, headBytes) {
        const { bytes, size } = await readBoundedFilePrefix(filePath, headBytes, '附件')
        return { size, head: bytes }
      },
      readLocalFile: (filePath, maximumBytes) => readBoundedOwnedFile(filePath, maximumBytes),
      async pickFiles(kinds) {
        const options = {
          title: '选择附件',
          properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
          filters: buildAttachmentFilters(kinds),
        }
        const parent = parentWindow()
        const result = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options))
        return result.canceled ? [] : result.filePaths
      },
      async readClipboardImage() {
        const png = await readClipboardPng(clipboard)
        if (!png) return null
        const image = nativeImage.createFromBuffer(png)
        return image.isEmpty() ? null : image.toPNG()
      },
      readClipboardFiles: () => readClipboardFilePaths(clipboard, process.platform),
    },
    async saveExport(fileName, markdown) {
      const options = {
        title: '导出对话',
        defaultPath: path.join(app.getPath('downloads'), fileName),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      }
      const parent = parentWindow()
      const result = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options))
      if (result.canceled || !result.filePath) return false
      await writeAtomicSafeUtf8File(result.filePath, markdown, '对话导出文件')
      return true
    },
  }
}
