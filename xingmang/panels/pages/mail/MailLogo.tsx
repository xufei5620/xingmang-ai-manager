import type { MailAiFamily, MailProviderId } from '../../../core/mail-contract'
import gemini from '../../assets/mail/gemini.svg'
import gmail from '../../assets/mail/gmail.svg'
import icloud from '../../assets/mail/icloud.svg'
import netease from '../../assets/mail/netease.svg'
import qq from '../../assets/mail/qq.svg'
import { ProviderLogo } from '../../ui/ProviderLogo'

const mailLogos: Readonly<Record<MailProviderId, string>> = { qq, netease, icloud, gmail }

export function MailLogo({ providerId, size }: { providerId: MailProviderId; size: number }) {
  return <img src={mailLogos[providerId]} width={size} height={size} alt="" />
}

export function ModelLogo({ family, size }: { family: MailAiFamily; size: number }) {
  if (family === 'gemini') return <img src={gemini} width={size} height={size} alt="" />
  return <ProviderLogo name={family === 'gpt' ? 'openai' : family} size={size} />
}
