import path from 'node:path'
import type { SaveDialogOptions, SaveDialogReturnValue } from 'electron'
import { writeAtomicSafeBinaryFile } from '../safe-local-data'

export interface DocumentToSave {
  defaultName: string
  /** 不带点。 */
  extension: string
  typeLabel: string
  content: Buffer
}

export interface DocumentSaverOptions {
  showSaveDialog(options: SaveDialogOptions): Promise<SaveDialogReturnValue>
  downloadsDirectory(): string
}

export class DocumentSaveError extends Error {
  constructor(cause: unknown) { super('文件没能存下来。', { cause }) }
}

/** 位置只由客户在系统保存框里选，交回去的只有文件名。canProceed 在客户选完以后再问一次：保存框开着的时候可能换了账号。 */
export type DocumentSaver = (document: DocumentToSave, canProceed: () => void) => Promise<string | null>

const reservedCharacters = /[<>:"/\\|?*\u0000-\u001f\u007f]/g

export function buildDocumentName(name: string, extension: string): string {
  const base = name.replace(reservedCharacters, '').replace(/[. ]+$/, '').trim().slice(0, 120)
  return `${base || '文件'}.${extension}`
}

export function createDocumentSaver({ showSaveDialog, downloadsDirectory }: DocumentSaverOptions): DocumentSaver {
  return async ({ defaultName, extension, typeLabel, content }, canProceed) => {
    const picked = await showSaveDialog({
      title: '保存文件',
      defaultPath: path.join(downloadsDirectory(), buildDocumentName(defaultName, extension)),
      filters: [{ name: typeLabel, extensions: [extension] }],
    })
    if (picked.canceled || !picked.filePath) return null
    canProceed()
    try {
      await writeAtomicSafeBinaryFile(picked.filePath, content, typeLabel)
    } catch (error) {
      throw new DocumentSaveError(error)
    }
    return path.basename(picked.filePath)
  }
}
