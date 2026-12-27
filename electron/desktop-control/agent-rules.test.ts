import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildAgentExamples, buildAgentRules, formatAgentFile } from './agent-rules.test-support'

const directory = path.resolve(__dirname, '../../native/xm-cu-agent/rules')

// After changing a rule: vitest run electron/desktop-control/agent-rules.test.ts -u, then run the tests of the helper as well.
describe('the rules handed to the helper', () => {
  it('are the ones in use here', async () => {
    await expect(formatAgentFile(buildAgentRules())).toMatchFileSnapshot(path.join(directory, 'rules.json'))
  })

  it('come with the answers given here, for the helper to compare its own with', async () => {
    await expect(formatAgentFile(buildAgentExamples())).toMatchFileSnapshot(path.join(directory, 'examples.json'))
  })
})
