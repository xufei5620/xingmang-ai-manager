import { useEffect, useEffectEvent, useState, type RefObject } from 'react'

/** 客户从文件夹、桌面或别的软件拖进来的。文件夹读不了里面的，只记有几个。 */
export interface DroppedFiles {
  readonly files: readonly File[]
  readonly folders: number
}

// 菜单和里面的二次确认画在页面外，不像弹窗那样一定会把后面设成 inert。
export function coveredByOverlay(surface: HTMLElement): boolean {
  return Boolean(surface.closest('[inert], [hidden]') || surface.ownerDocument.querySelector('.xm-overlay-root .xm-popover, .xm-overlay-root .xm-dialog-layer'))
}

export function readDrop(data: Pick<DataTransfer, 'items'>): DroppedFiles {
  const files: File[] = []
  let folders = 0
  for (const item of data.items) {
    if (item.kind !== 'file') continue
    if (item.webkitGetAsEntry()?.isDirectory) folders += 1
    else {
      const file = item.getAsFile()
      if (file) files.push(file)
    }
  }
  return { files, folders }
}

/**
 * 整个页面都接得住，不用对准输入框；拖在上面时输入框要亮起来，回的就是这个。
 * 页面里自己的图片被拖了一下不算，盖着弹窗或菜单时也不收。
 */
export function useFileDrop(box: RefObject<HTMLElement | null>, onDrop: ((dropped: DroppedFiles) => void) | undefined): boolean {
  const [over, setOver] = useState(false)
  const enabled = onDrop !== undefined
  const receive = useEffectEvent((dropped: DroppedFiles) => onDrop?.(dropped))

  useEffect(() => {
    if (!enabled) return
    let ownDrag = false
    const accepts = (event: DragEvent) => !ownDrag && !event.defaultPrevented && event.dataTransfer?.types.includes('Files') && box.current !== null && !coveredByOverlay(box.current)
    const start = () => { ownDrag = true }
    const end = () => { ownDrag = false }
    const hover = (event: DragEvent) => {
      const accepted = accepts(event)
      setOver(Boolean(accepted))
      if (!accepted || !event.dataTransfer) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
    // 出了窗口、按了 Esc，才没有下一个目标。
    const leave = (event: DragEvent) => { if (event.relatedTarget === null) setOver(false) }
    const drop = (event: DragEvent) => {
      setOver(false)
      if (!accepts(event) || !event.dataTransfer) return
      event.preventDefault()
      const dropped = readDrop(event.dataTransfer)
      if (dropped.files.length > 0 || dropped.folders > 0) receive(dropped)
    }
    document.addEventListener('dragstart', start)
    document.addEventListener('dragend', end)
    // 拖到一半页面换了版面，指着的元素变了，浏览器这一下只发 dragenter。不在这里接住，紧接着松手就等于没拖。
    document.addEventListener('dragenter', hover)
    document.addEventListener('dragover', hover)
    document.addEventListener('dragleave', leave)
    document.addEventListener('drop', drop)
    return () => {
      document.removeEventListener('dragstart', start)
      document.removeEventListener('dragend', end)
      document.removeEventListener('dragenter', hover)
      document.removeEventListener('dragover', hover)
      document.removeEventListener('dragleave', leave)
      document.removeEventListener('drop', drop)
      setOver(false)
    }
  }, [box, enabled])

  return over
}
