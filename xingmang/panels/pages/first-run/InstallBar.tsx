import type { DesktopPlatform } from '../../app/types'
import { classNames } from '../../ui/class-names'
import { Icon } from '../../ui/Icon'
import { ProblemCode } from '../../ui/ProblemCode'
import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'
import { InstallButtons } from './InstallButtons'
import { InstallProgress } from './InstallProgress'
import { appendToName, describeInstall, describeSetupSend, describeStage, joinName } from './install-copy'
import type { InstallActions, InstallTarget, InstallView } from './types'
import './first-run.css'

interface InstallBarProps {
  target: InstallTarget
  view: InstallView
  platform: DesktopPlatform
  actions: InstallActions
  pendingSetup?: 'send' | 'review'
}

/** 首页输入框底边那一条。它只说装到哪了，不拦打字，也不拦发送。 */
export function InstallBar({ target, view, platform, actions, pendingSetup }: InstallBarProps) {
  const copy = describeInstall(view, target.name, platform, target.id)
  return (
    <div className={classNames('first-run-bar', copy.tone)}>
      {copy.icon === 'provider' ? <ProviderLogo name={target.logo} size={18} /> : <Icon name={copy.icon} size={18} className="first-run-tone" />}
      <span className="first-run-bar-text" role="status">
        <b>{copy.title}</b>
        {copy.spaceHint && <span>{copy.spaceHint}</span>}
        {/* 在一条里，一句话后面不带句号。 */}
        {copy.detail && <span>{copy.detail.replace(/。$/, '')}</span>}
        {pendingSetup && view.status === 'failed' && view.configuration && (
          <span className="first-run-send-hint">{pendingSetup === 'review' && '请先核对补充要求，'}{describeSetupSend(view.configuration)}</span>
        )}
      </span>
      {view.status === 'failed' && <ProblemCode code={view.problemCode} />}
      {view.status === 'installing' && (
        <>
          <span className="first-run-stage" role="status">{describeStage(view.stage)}</span>
          <InstallProgress label={copy.title} percent={view.percent} />
          {view.percent !== null && <span className="first-run-percent xm-number">{view.percent}%</span>}
        </>
      )}
      <InstallButtons copy={copy} actions={actions} />
    </div>
  )
}

interface SwitchedProviderBarProps {
  from: InstallTarget
  toName: string
}

/** 默认那一家还没有可用的型号，先换成能用的，并说清楚换成了谁。 */
export function SwitchedProviderBar({ from, toName }: SwitchedProviderBarProps) {
  return (
    <div className="first-run-bar switched" role="status">
      <ProviderLogo name={from.logo} size={17} />
      <span>{appendToName(from.name, joinName('暂未开通，已切换为', toName))}</span>
    </div>
  )
}
