import { afterEach, beforeEach, expect, it } from 'vitest'
import { i18n, translate as t } from '@/i18n/i18n'
import { formatCreditCount } from '../../../../../shared/agent-usage/display/credit-count-format'
import { formatCurrencyAmount } from '../../../../../shared/agent-usage/display/currency-format'
import { formatCompactExtraUsage } from './format-compact-extra-usage'
import { renderUncappedBalanceLine } from './provider-extra-usage-section'

// XINGMANG-HOOK: Scheme A drops non-zh/en runtime locales; inline the minimal plural fixtures used only by this test.
const TEST_CATALOGS = {
  de: {
    auto: {
      components: {
        status: {
          bar: {
            StatusBar: {
              '4025a6f62f': 'Unbegrenzt',
              '4fba7dc1e7': '{{value0}} Guthaben',
              a95969101f_one: '{{value0}} Credit',
              a95969101f_other: '{{value0}} Credits'
            },
            tooltip: {
              '56c0d70577': 'Unbegrenzt',
              '87b5bda4d3_one': '{{value0}} Credit verfügbar',
              '87b5bda4d3_other': '{{value0}} Credits verfügbar',
              f6a27a3c0a: '{{value0}} verfügbar'
            }
          }
        }
      }
    }
  },
  es: {
    auto: {
      components: {
        status: {
          bar: {
            StatusBar: {
              '4025a6f62f': 'Ilimitado',
              '4fba7dc1e7': 'saldo {{value0}}',
              a95969101f_one: '{{value0}} crédito',
              a95969101f_many: '{{value0}} créditos',
              a95969101f_other: '{{value0}} créditos'
            },
            tooltip: {
              '56c0d70577': 'Ilimitado',
              '87b5bda4d3_one': '{{value0}} crédito disponible',
              '87b5bda4d3_many': '{{value0}} créditos disponibles',
              '87b5bda4d3_other': '{{value0}} créditos disponibles',
              f6a27a3c0a: '{{value0}} disponibles'
            }
          }
        }
      }
    }
  },
  fr: {
    auto: {
      components: {
        status: {
          bar: {
            StatusBar: {
              '4025a6f62f': 'Illimité',
              '4fba7dc1e7': 'solde {{value0}}',
              a95969101f_one: '{{value0}} crédit',
              a95969101f_many: '{{value0}} crédits',
              a95969101f_other: '{{value0}} crédits'
            },
            tooltip: {
              '56c0d70577': 'Illimité',
              '87b5bda4d3_one': '{{value0}} crédit disponible',
              '87b5bda4d3_many': '{{value0}} crédits disponibles',
              '87b5bda4d3_other': '{{value0}} crédits disponibles',
              f6a27a3c0a: 'Disponible : {{value0}}'
            }
          }
        }
      }
    }
  },
  pt: {
    auto: {
      components: {
        status: {
          bar: {
            StatusBar: {
              '4025a6f62f': 'Ilimitado',
              '4fba7dc1e7': 'Saldo {{value0}}',
              a95969101f_zero: '{{value0}} créditos',
              a95969101f_one: '{{value0}} crédito',
              a95969101f_many: '{{value0}} créditos',
              a95969101f_other: '{{value0}} créditos'
            },
            tooltip: {
              '56c0d70577': 'Ilimitado',
              '87b5bda4d3_zero': '{{value0}} créditos disponíveis',
              '87b5bda4d3_one': '{{value0}} crédito disponível',
              '87b5bda4d3_many': '{{value0}} créditos disponíveis',
              '87b5bda4d3_other': '{{value0}} créditos disponíveis',
              f6a27a3c0a: '{{value0}} disponíveis'
            }
          }
        }
      }
    }
  },
  ru: {
    auto: {
      components: {
        status: {
          bar: {
            StatusBar: {
              '4025a6f62f': 'Без ограничений',
              '4fba7dc1e7': 'баланс {{value0}}',
              a95969101f_one: '{{value0}} кредит',
              a95969101f_few: '{{value0}} кредита',
              a95969101f_many: '{{value0}} кредитов',
              a95969101f_other: '{{value0}} кредита'
            },
            tooltip: {
              '56c0d70577': 'Без ограничений',
              '87b5bda4d3_one': 'Доступен {{value0}} кредит',
              '87b5bda4d3_few': 'Доступно {{value0}} кредита',
              '87b5bda4d3_many': 'Доступно {{value0}} кредитов',
              '87b5bda4d3_other': 'Доступно {{value0}} кредита',
              f6a27a3c0a: 'Доступно: {{value0}}'
            }
          }
        }
      }
    }
  }
} as const

let previousLanguage: string
let previousBundles: Map<string, Record<string, unknown> | undefined>

const currency = (balance: number | null) => ({
  enabled: true,
  disabledReason: null,
  resetsAt: null,
  unit: 'currency' as const,
  balance,
  currencyCode: 'USD',
  spent: null,
  spendLimit: null,
  spentPercent: null
})

const credits = (balance: number, unlimited = false) => ({
  enabled: true,
  disabledReason: null,
  resetsAt: null,
  unit: 'credits' as const,
  balance,
  unlimited
})

beforeEach(async () => {
  previousLanguage = i18n.language
  previousBundles = new Map()
  for (const [locale, catalog] of Object.entries(TEST_CATALOGS)) {
    previousBundles.set(locale, structuredClone(i18n.getResourceBundle(locale, 'translation')))
    i18n.addResourceBundle(locale, 'translation', catalog, true, true)
  }
  await i18n.changeLanguage('en')
})

afterEach(async () => {
  for (const [locale, bundle] of previousBundles) {
    i18n.removeResourceBundle(locale, 'translation')
    if (bundle) {
      i18n.addResourceBundle(locale, 'translation', bundle)
    }
  }
  await i18n.changeLanguage(previousLanguage)
})

it('names a currency balance', () => {
  expect(formatCompactExtraUsage(currency(12), t)).toBe(`${formatCurrencyAmount(12, 'USD')} bal`)
})

it('an unavailable currency balance is blank', () => {
  expect(formatCompactExtraUsage(currency(null), t)).toBe('')
})

it('pluralizes credit balances using the rounded displayed count in English', () => {
  const cases: [number, string, string][] = [
    [-1, '0 credits', '0 credits available'],
    [Number.NaN, '0 credits', '0 credits available'],
    [0, '0 credits', '0 credits available'],
    [0.4, '0 credits', '0 credits available'],
    [0.5, '1 credit', '1 credit available'],
    [0.8, '1 credit', '1 credit available'],
    [1, '1 credit', '1 credit available'],
    [1.2, '1 credit', '1 credit available'],
    [1.5, '2 credits', '2 credits available'],
    [40, '40 credits', '40 credits available']
  ]
  for (const [balance, chip, line] of cases) {
    expect(formatCompactExtraUsage(credits(balance), t)).toBe(chip)
    expect(renderUncappedBalanceLine(credits(balance), t)).toBe(line)
  }
  expect(formatCompactExtraUsage(credits(0, true), t)).toBe('Unlimited')
  expect(renderUncappedBalanceLine(credits(0, true), t)).toBe('Unlimited')
})

it('handles Portuguese zero, singular, and plural credit balances', async () => {
  await i18n.changeLanguage('pt')
  expect(formatCompactExtraUsage(credits(0), t)).toBe('0 créditos')
  expect(renderUncappedBalanceLine(credits(0), t)).toBe('0 créditos disponíveis')
  expect(formatCompactExtraUsage(credits(0.4), t)).toBe('0 créditos')
  expect(formatCompactExtraUsage(credits(0.8), t)).toBe('1 crédito')
  expect(renderUncappedBalanceLine(credits(0.8), t)).toBe('1 crédito disponível')
  expect(formatCompactExtraUsage(credits(1.8), t)).toBe('2 créditos')
  expect(renderUncappedBalanceLine(credits(2), t)).toBe('2 créditos disponíveis')
  const million = formatCreditCount(1_000_000)
  expect(formatCompactExtraUsage(credits(1_000_000), t)).toBe(`${million} créditos`)
  expect(renderUncappedBalanceLine(credits(1_000_000), t)).toBe(`${million} créditos disponíveis`)
})

it('selects Russian one, few, and many credit forms from the rounded count', async () => {
  await i18n.changeLanguage('ru')
  const cases: [number, string, string][] = [
    [0, '0 кредитов', 'Доступно 0 кредитов'],
    [0.8, '1 кредит', 'Доступен 1 кредит'],
    [1, '1 кредит', 'Доступен 1 кредит'],
    [2, '2 кредита', 'Доступно 2 кредита'],
    [4, '4 кредита', 'Доступно 4 кредита'],
    [5, '5 кредитов', 'Доступно 5 кредитов'],
    [11, '11 кредитов', 'Доступно 11 кредитов'],
    [21, '21 кредит', 'Доступен 21 кредит']
  ]
  for (const [balance, chip, line] of cases) {
    expect(formatCompactExtraUsage(credits(balance), t)).toBe(chip)
    expect(renderUncappedBalanceLine(credits(balance), t)).toBe(line)
  }
})

it('selects German, Spanish, and French plural forms from the rounded count', async () => {
  await i18n.changeLanguage('de')
  expect(formatCompactExtraUsage(credits(0), t)).toBe('0 Credits')
  expect(formatCompactExtraUsage(credits(0.8), t)).toBe('1 Credit')
  expect(renderUncappedBalanceLine(credits(1), t)).toBe('1 Credit verfügbar')
  expect(formatCompactExtraUsage(credits(2), t)).toBe('2 Credits')

  await i18n.changeLanguage('es')
  expect(formatCompactExtraUsage(credits(0), t)).toBe('0 créditos')
  expect(formatCompactExtraUsage(credits(0.8), t)).toBe('1 crédito')
  expect(renderUncappedBalanceLine(credits(1), t)).toBe('1 crédito disponible')
  expect(formatCompactExtraUsage(credits(2), t)).toBe('2 créditos')

  await i18n.changeLanguage('fr')
  expect(formatCompactExtraUsage(credits(0), t)).toBe('0 crédit')
  expect(renderUncappedBalanceLine(credits(0), t)).toBe('0 crédit disponible')
  expect(formatCompactExtraUsage(credits(1), t)).toBe('1 crédit')
  expect(formatCompactExtraUsage(credits(1.8), t)).toBe('2 crédits')
  expect(renderUncappedBalanceLine(credits(2), t)).toBe('2 crédits disponibles')
})
