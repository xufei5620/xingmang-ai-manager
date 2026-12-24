import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Clapperboard, KeyRound, MessageCircle, Moon, Sun, X, Zap } from 'lucide-react'
import QRCode from 'qrcode'
import type { PackageSite } from '../../../../electron/package-site'
import { resolveSupportServiceUrl } from '../../../../electron/relay-sites'
import { currentWindowOs } from '../../../../src/renderer-v2/features/app/window-os'
import { WelcomeStarfield } from '../../../../src/renderer-v2/features/auth/WelcomeStarfield'
import { packageAccountCopy } from '../../../../src/renderer-v2/features/auth/package-accounts'
import { AntigravityIcon, ClaudeIcon, GrokIcon, OpenAIIcon } from '../../../../src/renderer-v2/ui/vendor-icons'
import symbolLight from '../../../../assets/brand/v3/symbol-standard.svg'
import symbolDark from '../../../../assets/brand/v3/symbol-dark.svg'
import wordmarkLight from '../../../../assets/brand/v3/wordmark-navy.svg'
import wordmarkDark from '../../../../assets/brand/v3/wordmark-dark.svg'
import './welcome.css'

interface WelcomeProps {
  onLogin: () => void
  onRegister?: () => void
  onLegal: (document: 'terms' | 'privacy') => void
  packageSite?: PackageSite
}

const planets = [
  { name: 'Claude Code', Icon: ClaudeIcon },
  { name: 'Codex CLI', Icon: OpenAIIcon },
  { name: 'Antigravity', Icon: AntigravityIcon },
  { name: 'Grok Build', Icon: GrokIcon },
]

function Orbit({ symbol }: { symbol: string }) {
  return <div className="auth-orbit-scene" role="img" aria-label="星芒与 AI 编程工具的星轨" data-testid="welcome-orbit-scene">
    <div className="auth-orbit-ellipses" aria-hidden="true"><i /><i /><i /><b /></div>
    <div className="auth-orbit-glow" aria-hidden="true" />
    <div className="auth-orbit-beam" aria-hidden="true" />
    <div className="auth-orbit-ring">
      {planets.map(({ name, Icon }, index) => <span className="auth-orbit-satellite" data-position={index} key={name}>
        <span className="auth-orbit-planet"><Icon size={22} aria-hidden="true" />{name}</span>
      </span>)}
    </div>
    <div className="auth-orbit-core"><img className="xm-logo" src={symbol} alt="" height={105} /></div>
  </div>
}

// 与原版 useSupportContact 共用分站规则与编码参数。只把客服地址画成图，不打开外部页面。
export function supportQrImage(packageSite?: PackageSite) {
  return QRCode.toDataURL(resolveSupportServiceUrl(null, packageSite), { width: 192, margin: 1, errorCorrectionLevel: 'M' })
}

function useSupportImage(packageSite?: PackageSite) {
  const [image, setImage] = useState<{ site?: PackageSite; src: string }>()
  useEffect(() => {
    let active = true
    void supportQrImage(packageSite)
      .then((src) => { if (active) setImage({ site: packageSite, src }) })
      .catch(() => { if (active) setImage({ site: packageSite, src: '' }) })
    return () => { active = false }
  }, [packageSite])
  return image?.site === packageSite ? image?.src : undefined
}

function useWelcomeAppearance() {
  const [systemDark, setSystemDark] = useState(() => typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches)
  const [preference, setPreference] = useState<boolean>()
  const [idle, setIdle] = useState(false)
  useEffect(() => {
    const theme = matchMedia('(prefers-color-scheme: dark)')
    const update = () => setSystemDark(theme.matches)
    // 刚挂载的 WebContentsView 有时要等第一次点击才有焦点，初次可见就开始转。
    const resume = () => setIdle(document.hidden)
    const pause = () => setIdle(true)
    update()
    resume()
    theme.addEventListener('change', update)
    window.addEventListener('focus', resume)
    window.addEventListener('blur', pause)
    document.addEventListener('visibilitychange', resume)
    return () => {
      theme.removeEventListener('change', update)
      window.removeEventListener('focus', resume)
      window.removeEventListener('blur', pause)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [])
  const dark = preference ?? systemDark
  return { dark, idle, toggle: () => setPreference(!dark) }
}

type Info = 'steps' | 'support'

function WelcomeInfo({ info, support, qr, register, onClose, onLogin }: {
  info: Info
  support: string
  qr?: string
  register: boolean
  onClose: () => void
  onLogin: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = info === 'steps' ? '使用步骤' : '微信扫码联系客服'
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [])
  return <dialog className="xm-welcome-info" aria-label={title} ref={dialog} onClose={onClose}
    onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
    <div className="xm-welcome-dialog-body">
      <header>
        <h2>{title}</h2>
        <button type="button" className="xm-welcome-icon" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={17} /></button>
      </header>
      {info === 'steps' ? <>
        <ol>
          <li><strong>登录账号</strong><p>{register ? '已有星芒账号可直接登录。第一次使用，请先注册新账号。' : '使用注册邮箱和密码登录。'}</p></li>
          <li><strong>安装并连接工具</strong><p>在「安装与配置」里选择需要的工具。已安装的工具可以直接连接星芒。</p></li>
          <li><strong>开始使用</strong><p>打开项目文件夹，选择已连接的工具，告诉它你想完成的任务。</p></li>
        </ol>
        <button type="button" className="xm-welcome-btn primary" onClick={onLogin}>去登录</button>
      </> : <div className="xm-welcome-contact">
        {qr ? <img src={qr} alt="微信客服二维码" /> : <p role="status">{qr === '' ? '二维码生成失败，请复制下方客服链接。' : '正在生成二维码…'}</p>}
        <p>安装、充值到账等问题均可咨询。</p>
        <input aria-label="微信客服链接" readOnly value={support} onFocus={(event) => event.currentTarget.select()} />
      </div>}
    </div>
  </dialog>
}

export function WelcomeScreen({ onLogin, onRegister, onLegal, packageSite }: WelcomeProps) {
  const copy = packageAccountCopy(packageSite)
  const { dark, idle, toggle } = useWelcomeAppearance()
  const [info, setInfo] = useState<Info>()
  const qr = useSupportImage(packageSite)
  const register = copy.registration && !!onRegister
  const symbol = dark ? symbolDark : symbolLight
  return <section className="xm-welcome" data-theme={dark ? 'dark' : 'light'} data-os={currentWindowOs()} aria-label="星芒 AI">
    <div className="auth-welcome" data-testid="welcome-page" data-motion-idle={idle || !!info}>
      <WelcomeStarfield />
      <button type="button" className="xm-welcome-icon xm-welcome-theme" aria-label="切换深浅色" title="切换深浅色"
        onClick={toggle} data-testid="welcome-theme">{dark ? <Sun size={16} /> : <Moon size={16} />}</button>
      <div className="auth-welcome-hero">
        <div className="auth-welcome-copy">
          <div className="auth-welcome-brand">
            <img className="xm-logo" src={symbol} alt="" height={64} />
            <img className="xm-logo" src={dark ? wordmarkDark : wordmarkLight} alt="星芒 AI" height={40} />
          </div>
          <h1>安装即用的<br />AI 编程工具</h1>
          <p className="auth-welcome-lead">一个账号，畅用多款 AI 编程工具。运行环境、安装与密钥均自动配置，无需输入命令或修改配置文件。</p>
          <div className="auth-welcome-cta">
            <button type="button" className="xm-welcome-btn primary" onClick={onLogin} data-testid="welcome-login">登录</button>
            {register && <button type="button" className="xm-welcome-btn" onClick={onRegister} data-testid="welcome-register">注册新账号</button>}
          </div>
          <div className="auth-welcome-links">
            <button type="button" aria-haspopup="dialog" onClick={() => setInfo('steps')} data-testid="welcome-steps">查看使用步骤</button>
            <button type="button" onClick={() => onLegal('terms')} data-testid="welcome-terms">用户协议</button>
            <button type="button" onClick={() => onLegal('privacy')} data-testid="welcome-privacy">隐私政策</button>
          </div>
        </div>
        <Orbit symbol={symbol} />
      </div>
      <div className="auth-welcome-foot">
        <div className="auth-welcome-feature"><Zap size={16} aria-hidden="true" /><div><strong>无需输入命令</strong><p>一键完成安装，失败时自动还原。</p></div></div>
        <div className="auth-welcome-feature"><KeyRound size={16} aria-hidden="true" /><div><strong>一个账号就够</strong><p>每个工具的密钥自动配好，额度共用。</p></div></div>
        <div className="auth-welcome-feature"><Clapperboard size={16} aria-hidden="true" /><div><strong>不止写代码</strong><p>{copy.video ? '聊天、出图、画布、视频剪辑，用的是同一个账号。' : '聊天、出图、画布，用的是同一个账号。'}</p></div></div>
        <div className="auth-welcome-support" data-testid="welcome-support">
          <button type="button" aria-label="放大微信客服二维码" aria-haspopup="dialog" className="xm-welcome-qr" onClick={() => setInfo('support')}>
            {qr ? <img src={qr} alt="微信客服二维码" /> : <MessageCircle size={28} aria-hidden="true" />}
          </button>
          <div>
            <strong>安装遇到问题？联系客服</strong><p>微信扫码咨询，安装、充值到账等问题均可联系。</p>
            <button type="button" className="xm-welcome-help" aria-haspopup="dialog" onClick={() => setInfo('support')} data-testid="welcome-help">打开客服<ArrowUpRight size={14} aria-hidden="true" /></button>
          </div>
        </div>
      </div>
    </div>
    {info && <WelcomeInfo info={info} qr={qr} support={resolveSupportServiceUrl(null, packageSite)} register={register}
      onClose={() => setInfo(undefined)} onLogin={() => { setInfo(undefined); onLogin() }} />}
  </section>
}
