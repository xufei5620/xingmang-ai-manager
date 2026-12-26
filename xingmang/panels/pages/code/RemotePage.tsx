import { PageHeader } from '../../app/PageHeader'
import computerPicture from '../../assets/code/computer.webp'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { findTool } from './code-view'
import { CodeLayout, type CodeFrameProps } from './CodeColumn'
import { ToolMark } from './ToolMark'
import type { RemoteDevice, RemoteWork } from './types'

export interface RemotePageProps extends CodeFrameProps {
  devices: ReadonlyArray<RemoteDevice>
  works: ReadonlyArray<RemoteWork>
  onAddDevice(): void
  onConnect(deviceId: string): void
  onWake(deviceId: string): void
  onOpenWork(workId: string): void
}

export function RemotePage(props: RemotePageProps) {
  const { devices, works, tools } = props
  return (
    <CodeLayout {...props} section="remote">
      <PageHeader title="远程电脑"><Button variant="primary" onClick={props.onAddDevice}><Icon name="plus" size={17} />添加设备</Button></PageHeader>
      <div className="code-page remote"><ScrollArea><div className="code-remote">
        {devices.length === 0 && <div className="code-page-empty"><b>尚未添加设备</b></div>}
        <div className="code-devices">
          {devices.map(({ id, name, system, online, detail }) => (
            <article key={id} className={classNames('code-device', !online && 'offline')} aria-label={name}>
              <div className="picture"><img src={computerPicture} height={136} alt="" /></div>
              <div className="info">
                <div className="name"><b>{name}</b>{!online && <span className="code-state faint"><Icon name="clock-3" size={16} />离线</span>}</div>
                <small>{system}</small><p>{detail}</p>
                <Button onClick={() => online ? props.onConnect(id) : props.onWake(id)}>{online ? '连接' : '唤醒'}</Button>
              </div>
            </article>
          ))}
        </div>
        {works.length > 0 && (
          <>
            <h2>远程任务</h2>
            <div className="code-list">
              {works.map(({ id, toolId, title, deviceName, running, detail }) => (
                <div key={id} className="code-remote-work">
                  <ToolMark logo={findTool(tools, toolId).logo} size={38} /><span className="text"><b>{title}</b><small>{deviceName}</small></span>
                  <span className={classNames('code-state', running ? 'running' : 'faint')}><Icon name={running ? 'loader-circle' : 'clock-3'} size={16} />{detail}</span>
                  <Button onClick={() => props.onOpenWork(id)}>打开</Button>
                </div>
              ))}
            </div>
          </>
        )}
      </div></ScrollArea></div>
    </CodeLayout>
  )
}
