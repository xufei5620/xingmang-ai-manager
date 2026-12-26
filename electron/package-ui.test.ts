import { describe, expect, it } from 'vitest'
import { resolveActiveUiMode, resolvePackageUiMetadata } from './package-ui'

describe('package ui mode resolution', () => {
  it('reads only exact 1.0 metadata and ignores unknown values', () => {
    expect(resolvePackageUiMetadata('1.0')).toBe('1.0')
    for (const value of [undefined, null, '', 'classic', ' 1.0', '1.0 ', '2.0', 1, true, {}]) {
      expect(resolvePackageUiMetadata(value)).toBe('classic')
    }
  })

  it('never trusts XINGMANG_UI environment variable in packaged builds', () => {
    expect(resolveActiveUiMode({
      isPackaged: true,
      metadata: { xingmangLocalBuild: true },
      env: { XINGMANG_UI: '1.0' },
      trialPreference: '1.0',
    })).toEqual({
      packagedUi: 'classic',
      trialSwitchAllowed: false,
      activeUi: 'classic',
    })
  })

  it('allows trial UI switching only for packaged 1.0 local or testing builds', () => {
    expect(resolveActiveUiMode({
      isPackaged: true,
      metadata: { xingmangUi: '1.0', xingmangLocalBuild: true, xingmangTestingBuild: false },
      trialPreference: 'classic',
    })).toEqual({
      packagedUi: '1.0',
      trialSwitchAllowed: true,
      activeUi: 'classic',
    })

    expect(resolveActiveUiMode({
      isPackaged: true,
      metadata: { xingmangUi: '1.0', xingmangLocalBuild: false, xingmangTestingBuild: true },
      trialPreference: 'classic',
    })).toEqual({
      packagedUi: '1.0',
      trialSwitchAllowed: true,
      activeUi: 'classic',
    })

    expect(resolveActiveUiMode({
      isPackaged: true,
      metadata: { xingmangUi: '1.0', xingmangLocalBuild: false, xingmangTestingBuild: false },
      trialPreference: 'classic',
    })).toEqual({
      packagedUi: '1.0',
      trialSwitchAllowed: false,
      activeUi: '1.0',
    })
  })

  it('allows XINGMANG_UI=1.0 and trial preference during unpackaged development runs', () => {
    expect(resolveActiveUiMode({
      isPackaged: false,
      metadata: {},
      env: { XINGMANG_UI: '1.0' },
      trialPreference: 'classic',
    })).toEqual({
      packagedUi: '1.0',
      trialSwitchAllowed: true,
      activeUi: 'classic',
    })

    expect(resolveActiveUiMode({
      isPackaged: false,
      metadata: {},
      env: {},
      trialPreference: '1.0',
    })).toEqual({
      packagedUi: 'classic',
      trialSwitchAllowed: false,
      activeUi: 'classic',
    })
  })
})
