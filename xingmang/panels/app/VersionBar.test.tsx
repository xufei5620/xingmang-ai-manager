import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { VersionBar } from './VersionBar'

describe('version bar', () => {
  it('shows the version and nothing else, and stays empty until it is known', () => {
    expect(renderToStaticMarkup(<VersionBar current="1.0.0" onOpen={() => undefined} />).replace(/<[^>]*>/g, '')).toBe('版本 1.0.0')
    expect(renderToStaticMarkup(<VersionBar onOpen={() => undefined} />)).toBe('<footer class="xm-versionbar"></footer>')
  })
})
