import { describe, expect, it } from 'vitest'
import { acceptsAnswer, evaluateOperationBudget, operationLimits } from './operation-limits'

const fresh = { runningMs: 0, actions: 0, pictures: 0, failuresInRow: 0 }

describe('evaluateOperationBudget', () => {
  it('stops to ask after a long run, many steps or many pictures', () => {
    expect(evaluateOperationBudget(fresh)).toBe('go')
    expect(evaluateOperationBudget({ ...fresh, runningMs: operationLimits.runMs })).toBe('ask-customer')
    expect(evaluateOperationBudget({ ...fresh, actions: operationLimits.actions })).toBe('ask-customer')
    expect(evaluateOperationBudget({ ...fresh, pictures: operationLimits.pictures })).toBe('ask-customer')
  })

  it('gives up after failing over and over', () => {
    expect(evaluateOperationBudget({ ...fresh, failuresInRow: operationLimits.failures })).toBe('give-up')
  })
})

describe('acceptsAnswer', () => {
  const asked = { id: 'c2', shownAt: 1_000 }

  it('takes an answer to the question on screen, once it has been up long enough to read', () => {
    expect(acceptsAnswer(asked, 'c2', 1_000 + operationLimits.settleMs)).toBe(true)
    expect(acceptsAnswer(asked, 'c2', 1_001)).toBe(false)
    expect(acceptsAnswer(asked, 'c1', 5_000)).toBe(false)
    expect(acceptsAnswer(asked, 'c2', 1_000 + operationLimits.answerMs)).toBe(false)
  })
})
