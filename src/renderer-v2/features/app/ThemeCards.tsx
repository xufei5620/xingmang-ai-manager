export type ThemeCardValue = 'system' | 'light' | 'dark'

const themeCardLabels: Record<ThemeCardValue, string> = { system: '跟随系统', light: '浅色', dark: '深色' }

/** 预览只在自己的子树内应用主题令牌。跟随系统时并排展示明暗两种外观。 */
function ThemePreview({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <span className="v2-theme-sample" data-theme={theme}>
      <i /><b /><span /><span /><span />
    </span>
  )
}

export function ThemeCards({
  options,
  value,
  onChange,
  testId,
}: {
  options: ReadonlyArray<{ value: ThemeCardValue; disabled?: boolean }>
  value: string
  onChange: (value: ThemeCardValue) => void
  testId?: string
}) {
  return (
    <div className="v2-theme-cards" role="group" aria-label="主题" data-testid={testId}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className="v2-theme-card"
          aria-pressed={value === option.value}
          disabled={option.disabled}
          onClick={() => onChange(option.value)}
        >
          <span className={`v2-theme-card-preview is-${option.value}`} aria-hidden="true">
            {option.value !== 'dark' && <ThemePreview theme="light" />}
            {option.value !== 'light' && <ThemePreview theme="dark" />}
          </span>
          <span className="v2-theme-card-label"><span className="v2-theme-card-radio" aria-hidden="true" />{themeCardLabels[option.value]}</span>
        </button>
      ))}
    </div>
  )
}
