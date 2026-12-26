import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'
import { classNames } from '../../ui/class-names'
import { describeConfirmation, describeOperation, progressShare } from './operation-state'
import type { DesktopOperation } from './types'
import { useSettledClick } from './use-settled-click'
import './desktop-control.css'

const ringLength = 2 * Math.PI * 10

interface OperationBarProps {
  operation: DesktopOperation
  provider: { name: string; logo: ProviderLogoName }
  appName: string
  onPause(): void
  onResume(): void
  onStop(): void
  onConfirm(): void
}

/**
 * 盖在客户桌面最上面的那一条。它在一个不抢焦点的小窗口里，Esc 由主进程收，不在这里听：
 * 客户的焦点在别的软件上，这里收不到键盘。
 */
export function OperationBar({ operation, provider, appName, onPause, onResume, onStop, onConfirm }: OperationBarProps) {
  const { title, detail } = describeOperation(operation, provider.name, appName)
  const settled = useSettledClick(operation.status === 'confirming' ? operation.question : operation.status)
  return (
    <div className={classNames('operation-bar', operation.status)} role="status" aria-label={title}>
      <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
        <circle cx="14" cy="14" r="10" className="track" />
        <circle cx="14" cy="14" r="10" className="done" strokeDasharray={`${ringLength * progressShare(operation.progress)} ${ringLength}`} transform="rotate(-90 14 14)" />
      </svg>
      <span className="operation-bar-text"><b>{title}</b>{detail && <small>{detail}</small>}</span>
      <i />
      {operation.status === 'confirming' ? (
        <>
          <button type="button" className="primary" onClick={settled(onConfirm)}>{describeConfirmation(operation.kind).accept}</button>
          <button type="button" onClick={onStop}>{describeConfirmation(operation.kind).refuse}</button>
        </>
      ) : (
        <>
          {operation.status === 'paused'
            ? <button type="button" className="primary" onClick={onResume}>继续</button>
            : <button type="button" onClick={onPause}>暂停</button>}
          <button type="button" onClick={onStop}>停止<kbd>Esc</kbd></button>
        </>
      )}
    </div>
  )
}

/** 屏幕四周的光边：看得出现在是 AI 在动。暂停时没有，也不挡点击。 */
export function OperationGlow() {
  return <div className="operation-glow" aria-hidden="true" />
}

/** AI 自己的指针，跟客户的鼠标分得开。坐标是屏幕上的像素。 */
export function OperationPointer({ logo, left, top, faded }: { logo: ProviderLogoName; left: number; top: number; faded?: boolean }) {
  return (
    <span className={classNames('operation-pointer', faded && 'faded')} style={{ left, top }} aria-hidden="true">
      <svg width="30" height="32" viewBox="0 0 30 32">
        <path d="M4 2.5 25.5 13.4c1.3.7 1.1 2.6-.3 3L16 18.900l-4.300 8.700c-.7 1.300-2.600 1.100-3-.300L2 5C1.600 3.400 2.700 1.800 4 2.500Z" fill="#2f6fce" stroke="#fff" strokeWidth="2.4" strokeLinejoin="round" />
      </svg>
      <b><ProviderLogo name={logo} size={17} onLight /></b>
    </span>
  )
}
