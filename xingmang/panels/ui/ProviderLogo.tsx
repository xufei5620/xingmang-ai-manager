import { classNames } from './class-names'
import antigravity from '../assets/providers/antigravity-color.svg'
import claudeCode from '../assets/providers/claudecode-color.svg'
import claude from '../assets/providers/claude-color.svg'
import deepseek from '../assets/providers/deepseek-color.svg'
import gemini from '../assets/providers/gemini-color.svg'
import grok from '../assets/providers/grok.svg'
import openai from '../assets/providers/openai.svg'
import workbuddy from '../assets/providers/workbuddy-color.svg'

const providerLogos = { antigravity, 'claude-code': claudeCode, claude, deepseek, gemini, grok, openai, workbuddy } as const

export type ProviderLogoName = keyof typeof providerLogos

interface ProviderLogoProps {
  name: ProviderLogoName
  size?: number
  /** 垫着白圆片时，深色界面里也保持原来的黑色。 */
  onLight?: boolean
}

export function ProviderLogo({ name, size = 20, onLight }: ProviderLogoProps) {
  const monochrome = name === 'openai' || name === 'grok'
  return (
    <img
      className={classNames('xm-provider-logo', monochrome && 'monochrome', onLight && 'on-light')}
      src={providerLogos[name]}
      width={size}
      height={size}
      alt=""
    />
  )
}

export function ProviderBadge({ name }: { name: ProviderLogoName }) {
  return <span className="xm-provider-badge"><ProviderLogo name={name} /></span>
}
