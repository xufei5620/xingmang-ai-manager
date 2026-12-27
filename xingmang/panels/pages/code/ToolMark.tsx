import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'

/** 白圆片里的一家标志，深色界面里也是白底。 */
export function ToolMark({ logo, size, ratio = .55 }: { logo: ProviderLogoName; size: number; ratio?: number }) {
  return <span className="code-mark" style={{ width: size, height: size }}><ProviderLogo name={logo} size={size * ratio} onLight /></span>
}
