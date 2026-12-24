import { describe, expect, it } from 'vitest'
import { supportsHarnessNode } from './harness-node-version'

describe('the pinned Harness engine range', () => {
  it.each(['24.22.3', 'v24.23.0', '24.22.4', '26.13.1', 'v26.14.0', '27.0.0'])('accepts %s', (version) => {
    expect(supportsHarnessNode(version)).toBe(true)
  })

  it.each([null, undefined, '', '24.22.2', '25.9.0', 'v26.13.0', '26.13.1-rc.1', 'v24.022.3', 'v27.1.0 extra'])
    ('does not treat %s as a supported Node release', (version) => {
      expect(supportsHarnessNode(version)).toBe(false)
    })
})
