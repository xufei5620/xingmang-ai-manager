import { describe, expect, it } from 'vitest'
import { teamworkDomain } from './teamwork'

describe('teamwork save retry', () => {
  it('keeps saving distinct from ordinary resumption and rejects other fields', () => {
    const parse = teamworkDomain.methods.resume.input
    const target = { teamworkId: 'team', revision: 3 }
    expect(parse(target)).toStrictEqual(target)
    expect(parse({ ...target, retrySave: true })).toEqual({ ...target, retrySave: true })
    expect(() => parse({ ...target, retrySave: false })).toThrow()
    expect(() => parse({ ...target, retrySave: 'true' })).toThrow()
    expect(() => parse({ ...target, retrySave: true, text: 'replacement' })).toThrow()
    expect(() => parse({ ...target, retrySave: true, revision: -1 })).toThrow()
  })
})
