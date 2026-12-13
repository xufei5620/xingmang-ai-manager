import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TutorialPage } from './TutorialPage'

describe('TutorialPage sticky progress bar', () => {
  it('renders a return-to-directory action inside the sticky progress bar while preserving the top back link', () => {
    const html = renderToStaticMarkup(
      <TutorialPage os="win" topic={{ sequence: 1, id: 'start' }} />,
    )
    expect(html).toContain('data-testid="tutorial-back"')
    expect(html).toContain('data-testid="tutorial-progress"')
    expect(html).toContain('data-testid="tutorial-progress-back"')
    expect(html).toContain('返回目录</button>')
    expect(html).toContain('class="v2-tutorial-progress-title"')
  })
})
