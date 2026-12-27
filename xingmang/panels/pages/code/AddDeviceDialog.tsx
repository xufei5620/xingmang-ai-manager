import { useState, type FormEvent, type InputHTMLAttributes } from 'react'
import computerPicture from '../../assets/code/computer.webp'
import { Button, IconButton, Segmented } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon, type IconName } from '../../ui/Icon'
import { findTool } from './code-view'
import { ToolMark } from './ToolMark'
import type { CodeTool, CodeToolId } from './types'

export interface ServerForm {
  address: string
  user: string
  port: string
  name: string
  auth: 'password' | 'key-file'
  /** 只在这个弹窗里，连上或关掉就没了，不写进记录。 */
  password: string
  /** 只有文件名，选文件走系统的对话框。 */
  keyFileName?: string
}

export type AddDeviceStep =
  | { kind: 'choose'; connecting?: boolean; error?: string }
  | { kind: 'fingerprint'; address: string; fingerprint: string }
  | { kind: 'connected'; name: string; system: string; tools: ReadonlyArray<{ toolId: CodeToolId; installed: boolean; installing?: boolean }> }

export interface AddDeviceDialogProps {
  tools: ReadonlyArray<CodeTool>
  step: AddDeviceStep
  initialKind?: 'computer' | 'server'
  initialForm?: Partial<ServerForm>
  onClose(): void
  onCopyDownloadLink(): void
  onChooseKeyFile(): Promise<string | undefined>
  onConnect(form: ServerForm): void
  onTrustFingerprint(): void
  onRejectFingerprint(): void
  onInstallTool(toolId: CodeToolId): void
}

const emptyForm: ServerForm = { address: '', user: '', port: '22', name: '', auth: 'password', password: '' }

function DeviceField({ icon, label, onValueChange, ...input }: { icon: IconName; label: string; onValueChange(value: string): void } & Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange'>) {
  return <label className="xm-field-box"><Icon name={icon} size={17} /><input {...input} aria-label={label} placeholder={label} autoComplete="off" onChange={(event) => onValueChange(event.target.value)} /></label>
}

function isPort(value: string): boolean {
  return /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
}

export function AddDeviceDialog(props: AddDeviceDialogProps) {
  const { step, tools, onClose } = props
  const [kind, setKind] = useState(props.initialKind ?? 'computer')
  const [form, setForm] = useState<ServerForm>({ ...emptyForm, ...props.initialForm })
  const change = (part: Partial<ServerForm>) => setForm((before) => ({ ...before, ...part }))
  const connecting = step.kind === 'choose' && Boolean(step.connecting)
  const ready = form.address.trim() !== '' && form.user.trim() !== '' && isPort(form.port) && (form.auth === 'password' ? form.password !== '' : form.keyFileName !== undefined) && !connecting

  function connect(event: FormEvent) {
    event.preventDefault()
    if (ready) props.onConnect(form)
  }

  async function chooseKeyFile() {
    const keyFileName = await props.onChooseKeyFile()
    if (keyFileName !== undefined) change({ keyFileName })
  }

  return (
    <Dialog label="添加设备" width={520} topPercent={16.67} className="code-add-device" onClose={onClose}>
      <IconButton icon="x" iconSize={19} label="关闭" title="关闭 Esc" className="code-dialog-close" onClick={onClose} />
      {step.kind === 'choose' && (
        <>
          <h2>添加设备</h2>
          <Segmented label="设备类型" options={[{ value: 'computer', label: '另一台电脑' }, { value: 'server', label: '服务器' }]} value={kind} onChange={(value) => setKind(value === 'server' ? value : 'computer')} />
        </>
      )}
      {step.kind === 'choose' && kind === 'computer' && (
        <>
          <div className="code-other-computer"><img src={computerPicture} height={132} alt="" /><b>在另一台电脑登录同一账号</b><span>登录后会自动出现在这里</span></div>
          <div className="code-dialog-actions"><Button onClick={props.onCopyDownloadLink}><Icon name="copy" size={16} />复制下载链接</Button><Button variant="primary" onClick={onClose}>完成</Button></div>
        </>
      )}
      {step.kind === 'choose' && kind === 'server' && (
        <form className="code-server-form" onSubmit={connect}>
          <DeviceField data-autofocus icon="server" label="服务器地址" value={form.address} spellCheck={false} onValueChange={(address) => change({ address })} />
          <div>
            <DeviceField icon="user" label="用户名" value={form.user} spellCheck={false} onValueChange={(user) => change({ user })} />
            <span className="port"><DeviceField icon="hash" label="端口" value={form.port} inputMode="numeric" onValueChange={(port) => change({ port })} /></span>
          </div>
          <div>
            <Segmented label="登录方式" options={[{ value: 'password', label: '密码' }, { value: 'key-file', label: '密钥文件' }]} value={form.auth} onChange={(auth) => change({ auth })} />
            {form.auth === 'password'
              ? <DeviceField icon="lock" label="密码" type="password" value={form.password} onValueChange={(password) => change({ password })} />
              : <button type="button" className="xm-field-box" onClick={() => void chooseKeyFile()}><Icon name="key-round" size={17} /><span className={form.keyFileName ? undefined : 'placeholder'}>{form.keyFileName ?? '选择密钥文件'}</span></button>}
          </div>
          <DeviceField icon="tag" label="名称（选填）" value={form.name} maxLength={40} onValueChange={(name) => change({ name })} />
          {step.error && <div className="code-form-error" role="alert"><Icon name="triangle-alert" size={16} />{step.error}</div>}
          <div className="code-dialog-actions"><Button onClick={onClose}>取消</Button><Button type="submit" variant={ready ? 'primary' : 'plain'} disabled={!ready}>{connecting ? '正在连接' : '连接'}</Button></div>
        </form>
      )}
      {step.kind === 'fingerprint' && (
        <>
          <h2>核对服务器指纹</h2>
          <p>首次连接 {step.address}，请确认与服务商提供的指纹一致。</p>
          <div className="code-fingerprint">SHA256:<br />{step.fingerprint}</div>
          <div className="code-dialog-actions"><Button onClick={props.onRejectFingerprint}>取消</Button><Button variant="primary" onClick={props.onTrustFingerprint}>信任并连接</Button></div>
        </>
      )}
      {step.kind === 'connected' && (
        <>
          <div className="code-connected"><span><Icon name="check" size={30} /></span><b>已连接</b><p>{step.name}，{step.system}</p></div>
          <div className="code-list">
            {step.tools.map(({ toolId, installed, installing }) => {
              const { name, logo } = findTool(tools, toolId)
              return <div key={toolId} className="code-device-tool"><ToolMark logo={logo} size={32} /><span>{name}</span>{installed ? <em><Icon name="check" size={16} />已安装</em> : <Button disabled={installing} aria-label={`安装 ${name}`} onClick={() => props.onInstallTool(toolId)}>{installing ? '正在安装' : '安装'}</Button>}</div>
            })}
          </div>
          <div className="code-dialog-actions"><Button variant="primary" onClick={onClose}>完成</Button></div>
        </>
      )}
    </Dialog>
  )
}
