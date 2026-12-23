import { DEFAULT_UI_LOCALE, resolveRendererUiLocale } from '../../../shared/i18n/ui-locale'
import {
  UI_LANGUAGE_CHINESE,
  UI_LANGUAGE_ENGLISH,
  UI_LANGUAGE_SYSTEM,
  UI_LANGUAGE_NATIVE_NAMES,
  type BuiltInUiLanguage,
  type UiLanguage
} from '../../../shared/i18n/ui-language'

export const DEFAULT_LOCALE = DEFAULT_UI_LOCALE

export const SHOW_UI_LANGUAGE_SETTING = true

export type UiLanguageChoice = {
  value: BuiltInUiLanguage
  labelKey: string
}

// XINGMANG-HOOK: Restrict UI language choices to system, en, and zh (M0-07 N-09).
export const UI_LANGUAGE_CHOICES: UiLanguageChoice[] = [
  { value: UI_LANGUAGE_SYSTEM, labelKey: 'settings.appearance.language.system' },
  { value: UI_LANGUAGE_ENGLISH, labelKey: 'settings.appearance.language.english' },
  { value: UI_LANGUAGE_CHINESE, labelKey: 'settings.appearance.language.chinese' }
]

export function getUiLanguageChoiceLabel(
  choice: UiLanguageChoice,
  translateFn: (key: string, fallback: string) => string
): string {
  return translateFn(choice.labelKey, UI_LANGUAGE_NATIVE_NAMES[choice.value])
}

export function resolveUiLocale(language: UiLanguage): string {
  return resolveRendererUiLocale(language)
}

export function getUiLanguageNativeLabel(language: BuiltInUiLanguage): string {
  return UI_LANGUAGE_NATIVE_NAMES[language]
}
