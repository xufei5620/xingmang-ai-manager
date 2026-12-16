import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LocalAvatar } from './LocalAvatar'

describe('LocalAvatar', () => {
  it('reads the account name to screen readers', () => {
    const html = renderToStaticMarkup(<LocalAvatar identity={null} name="小明" />)
    expect(html).toContain('aria-label="小明的头像"')
  })

  it('falls back to a site-neutral label when the account has no name', () => {
    const html = renderToStaticMarkup(<LocalAvatar identity={null} name="" />)
    expect(html).toContain('aria-label="账号的头像"')
    expect(html).not.toContain('星芒')
  })
})
