import type { ReactNode } from 'react'

export function SettingsHeading({ children }: { children: ReactNode }) {
  return <b className="rec-heading">{children}</b>
}

export function SettingsRow({ title, children }: { title: string; children: ReactNode }) {
  return <div className="rec-setting"><span>{title}</span>{children}</div>
}
