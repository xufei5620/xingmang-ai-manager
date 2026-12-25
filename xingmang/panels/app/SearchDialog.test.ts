import { describe, expect, it } from 'vitest'
import { searchEntries } from '../fixtures/shell'
import { matchSearchEntries } from './SearchDialog'

describe('search matching', () => {
  it('shows the first seven entries before anything is typed', () => {
    expect(matchSearchEntries(searchEntries, '  ')).toEqual(searchEntries.slice(0, 7))
  })

  it('matches names without caring about case, and hidden keywords', () => {
    expect(matchSearchEntries(searchEntries, 'bot').map(({ id }) => id)).toEqual(['bots'])
    expect(matchSearchEntries(searchEntries, '安装').map(({ id }) => id)).toEqual(['agents'])
    expect(matchSearchEntries(searchEntries, '不存在')).toEqual([])
  })
})
