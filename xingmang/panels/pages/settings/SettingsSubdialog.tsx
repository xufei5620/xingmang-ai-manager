import { useRef, type FormEvent, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { IconButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { useKeepFocus } from './use-keep-focus'
import './settings.css'

interface SettingsSubdialogProps {
  label: string
  width: number
  /** 窗口高 900 时离顶上多少像素，别的高度按比例。 */
  top: number
  className?: string
  /** 只是看内容、没有要填要选的，才开。 */
  closeOnScrim?: boolean
  /** 不给就没有关闭按钮，也不能按 Esc。 */
  onClose?(): void
  /** 底下一排按钮。窗口矮时内容自己滚，这一排一直看得见。 */
  footer?: ReactNode
  /** 给了就包成表单，按回车等于点主按钮。 */
  onSubmit?(): void
  children: ReactNode
}

/** 设置和账号里的小弹窗：右上角圆的关闭按钮，内容放不下时滚，底下按钮固定。 */
export function SettingsSubdialog({ label, width, top, className, closeOnScrim, onClose, footer, onSubmit, children }: SettingsSubdialogProps) {
  const body = useRef<HTMLDivElement>(null)
  useKeepFocus(body)
  const content = (
    <>
      <div ref={body} className="settings-sub-body" tabIndex={-1}>{children}</div>
      {footer && <footer className="settings-sub-footer">{footer}</footer>}
    </>
  )

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    onSubmit?.()
  }

  return (
    <Dialog label={label} width={width} topPercent={top / 9} className={classNames('settings-sub', className)} closeOnScrim={closeOnScrim} onClose={onClose}>
      {onSubmit ? <form noValidate onSubmit={submit}>{content}</form> : content}
      {onClose && <IconButton className="settings-sub-close" icon="x" iconSize={19} label="关闭" title="关闭 Esc" onClick={onClose} />}
    </Dialog>
  )
}
