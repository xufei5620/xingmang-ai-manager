import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { teamworkSamples } from '../../fixtures/teamwork'
import { findTextResult, hasTextResult, TextResult } from './TextResult'
import type { TeamworkTask } from './types'

const draft: TeamworkTask = {
  id: 't1', title: '文章', providerId: 'claude', stage: 1, steps: [], reviews: [], status: 'completed', resultText: '开头\n结尾',
}

describe('teamwork manuscript display', () => {
  it('shows the text when the planned file was never written, without replacing a real or undone file', () => {
    const task: TeamworkTask = { ...draft, artifact: { name: '稿件.md', icon: 'file', exists: false } }
    expect(hasTextResult(task)).toBe(true)
    expect(findTextResult({ ...teamworkSamples.finished, tasks: [task] }, task, false)?.task).toBe(task)
    expect(hasTextResult({ ...task, artifact: { ...task.artifact!, exists: true } })).toBe(false)
    expect(hasTextResult({ ...task, artifact: { ...task.artifact!, undone: true } })).toBe(false)
  })

  it('identifies a returned manuscript awaiting a decision without marking an accepted one', () => {
    const task: TeamworkTask = { ...draft, phase: 'review', status: 'needs-decision', reviews: [{ id: 'r', providerId: 'grok', verdict: 'returned' }] }
    const render = (value: TeamworkTask) => renderToStaticMarkup(<TextResult task={value} title="AI 回复" />)
    expect(render(task)).toContain('未通过检查')
    expect(render({ ...task, status: 'completed', phase: 'work' })).not.toContain('未通过检查')
  })
})
