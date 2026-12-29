import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ProblemCode } from './ProblemCode'

describe('problem code', () => {
  it.each(['P01-cx-dl-cut', 'P02-ds-ck-unk', 'P05-app-auth', 'P07-app-proxy', 'P17-app-hang'])('offers only the short code %s to copy', (code) => {
    const html = renderToStaticMarkup(<ProblemCode code={code} />)
    expect(html).toContain('aria-label="复制问题编号"')
    expect(html).toContain(code)
    expect(html).toContain('type="button"')
  })

  it('describes each copy button with its own visible code even when the same code occurs twice', () => {
    const html = renderToStaticMarkup(<><ProblemCode code="P05-app-net" /><ProblemCode code="P05-app-net" /></>)
    const ids = Array.from(html.matchAll(/<button[^>]* aria-describedby="([^"]+)"/g), (match) => match[1])
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(html).toContain('<span id="' + id + '">P05-app-net</span>')
  })

  it.each([undefined, '', 'P01-app-auth', 'P05-app-auth\n', 'P99-app-unk', 'P05-app-auth more', 'someone@example.org', 'P01-cx-dl-cancel', 'P01-oc-dl-cut'])('hides missing or malformed values such as %s', (code) => {
    expect(renderToStaticMarkup(<ProblemCode code={code} />)).toBe('')
  })
})
