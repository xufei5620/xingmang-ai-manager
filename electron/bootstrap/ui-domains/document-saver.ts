import { app, dialog } from 'electron'
import { createDocumentSaver, type DocumentSaver } from '../../adapters/save-document'
import type { UiDomainEnvironment } from './types'

/** 保存框挂在主窗口上；窗口关了就单独弹。 */
export function createMainWindowDocumentSaver({ mainWindow }: Pick<UiDomainEnvironment, 'mainWindow'>): DocumentSaver {
  return createDocumentSaver({
    showSaveDialog(options) {
      const parent = mainWindow()
      return parent && !parent.isDestroyed() ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options)
    },
    downloadsDirectory: () => app.getPath('downloads'),
  })
}
