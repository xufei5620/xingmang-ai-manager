import { useId, useState, type FocusEvent, type InputHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { ChevronDown, Eye, EyeOff, Search } from 'lucide-react';
import { cx, useUiText, type BaseProps } from './shared';

type Feedback = { error?: string; hint?: string; label?: ReactNode };
function FieldFeedback({ id, error, hint }: { id: string; error?: string; hint?: string }) {
  return error ? <em id={id} role="alert">{error}</em> : hint ? <small id={id}>{hint}</small> : null;
}
// addon: a small button that sits inside the box at its right end (「获取验证码」 in the v4 register form).
type FieldProps = BaseProps & Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style'> & Feedback & { mono?: boolean; password?: boolean; leading?: ReactNode; addon?: ReactNode; ref?: Ref<HTMLInputElement> };
export function Input({ error, hint, mono, password, leading, addon, label, testId, id: inputId, 'aria-describedby': describedBy, ...props }: FieldProps) {
  const [show, setShow] = useState(false); const [capsLock, setCapsLock] = useState(false); const generated = useId(); const id = inputId ?? generated; const helpId = id + '-help'; const capsId = id + '-caps'; const t = useUiText();
  // Only keyboard events expose getModifierState, so the lock is read from the
  // keys the user presses in the field: no polling, no state kept after blur.
  // Windows reports the post-toggle state on the CapsLock key's own keyup, so
  // both edges are tracked rather than keydown alone.
  const trackCapsLock = (event: KeyboardEvent<HTMLInputElement>) => setCapsLock(event.getModifierState('CapsLock'));
  const onKeyDown = password ? (event: KeyboardEvent<HTMLInputElement>) => { props.onKeyDown?.(event); trackCapsLock(event); } : props.onKeyDown;
  const onKeyUp = password ? (event: KeyboardEvent<HTMLInputElement>) => { props.onKeyUp?.(event); trackCapsLock(event); } : props.onKeyUp;
  const onBlur = password ? (event: FocusEvent<HTMLInputElement>) => { props.onBlur?.(event); setCapsLock(false); } : props.onBlur;
  const capsVisible = Boolean(password && capsLock && !props.disabled && !props.readOnly);
  return <div className="xm-field">{label && <label htmlFor={id}>{label}</label>}<div className={cx('xm-field-control', Boolean(leading) && 'has-leading', Boolean(addon) && 'has-addon')}>{leading && <span className="xm-field-leading" aria-hidden="true">{leading}</span>}<input {...props} id={id} className={cx(mono && 'xm-mono', error && 'has-error', password && 'xm-input-password')} data-testid={testId} type={password ? show ? 'text' : 'password' : props.type} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onBlur={onBlur} aria-invalid={Boolean(error)} aria-describedby={[describedBy, error || hint ? helpId : undefined, capsVisible ? capsId : undefined].filter(Boolean).join(' ') || undefined} />{password && <button aria-label={show ? t('hide') : t('show')} aria-pressed={show} className="xm-field-eye" onClick={() => setShow(!show)} disabled={props.disabled} type="button">{show ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}</button>}{addon && <span className="xm-field-addon">{addon}</span>}</div><FieldFeedback id={helpId} error={error} hint={hint} />{capsVisible && <small className="xm-field-caps" id={capsId} role="status" data-testid={testId ? testId + '-caps' : undefined}>{t('capsLock')}</small>}</div>;
}
export function Select({ options, error, hint, label, mono, testId, id: selectId, 'aria-describedby': describedBy, ...props }: BaseProps & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className' | 'style'> & Feedback & { options: Array<{ value: string; label: string; disabled?: boolean }>; mono?: boolean }) {
  const generated = useId(); const id = selectId ?? generated; const helpId = id + '-help';
  return <div className="xm-field">{label && <label htmlFor={id}>{label}</label>}<div className="xm-field-control"><select {...props} id={id} className={mono ? 'xm-mono' : undefined} data-testid={testId} aria-invalid={Boolean(error)} aria-describedby={[describedBy, error || hint ? helpId : undefined].filter(Boolean).join(' ') || undefined}>{options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}</select><ChevronDown size={15} className="xm-select-chevron" aria-hidden="true" /></div><FieldFeedback id={helpId} error={error} hint={hint} /></div>;
}
export function Textarea({ error, hint, mono, label, testId, id: textId, 'aria-describedby': describedBy, ...props }: BaseProps & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className' | 'style'> & Feedback & { mono?: boolean }) {
  const generated = useId(); const id = textId ?? generated; const helpId = id + '-help';
  return <div className="xm-field">{label && <label htmlFor={id}>{label}</label>}<textarea {...props} id={id} className={cx(mono && 'xm-mono', error && 'has-error')} data-testid={testId} aria-invalid={Boolean(error)} aria-describedby={[describedBy, error || hint ? helpId : undefined].filter(Boolean).join(' ') || undefined} /><FieldFeedback id={helpId} error={error} hint={hint} /></div>;
}
export function SearchInput({ value, onChange, placeholder, label, testId, disabled }: BaseProps & { value: string; onChange: (value: string) => void; placeholder?: string; label?: string; disabled?: boolean }) {
  const t = useUiText();
  return <label className="xm-search"><Search size={16} aria-hidden="true" /><input type="search" aria-label={label ?? placeholder ?? t('search')} disabled={disabled} data-testid={testId} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder ?? t('search')} /></label>;
}
export function Switch({ checked, onChange, label, description, disabled, testId, 'aria-label': ariaLabel }: BaseProps & { checked: boolean; onChange: (checked: boolean) => void; label?: ReactNode; description?: ReactNode; disabled?: boolean; 'aria-label'?: string }) {
  const id = useId(); const t = useUiText();
  return <div className="xm-switch-wrap" data-testid={testId}><button id={id} className={cx('xm-switch', checked && 'is-on')} aria-checked={checked} aria-label={!label ? ariaLabel ?? t('notifications') : undefined} aria-labelledby={label ? id + '-label' : undefined} aria-describedby={description ? id + '-description' : undefined} disabled={disabled} onClick={() => onChange(!checked)} role="switch" type="button"><i aria-hidden="true" /></button>{(label || description) && <div>{label && <label id={id + '-label'} htmlFor={id}>{label}</label>}{description && <small id={id + '-description'}>{description}</small>}</div>}</div>;
}
// A range with an unset state: value '' parks the thumb at fallback and shows placeholder where the number
// would be, so "left at the default" stays distinct from "chose the default value" (a chat parameter left
// unset is not sent at all, and the model's own default applies).
export function Slider({ label, value, fallback, min, max, step, hint, placeholder, onChange, testId }: BaseProps & { label: string; value: string; fallback: number; min: number; max: number; step: number; hint?: string; placeholder?: string; onChange: (value: string) => void }) {
  const id = useId(); const unset = value === '';
  return <div className="xm-slider"><label htmlFor={id}><span>{label}</span><b aria-hidden="true" data-unset={unset || undefined}>{unset ? placeholder : value}</b></label><input id={id} type="range" min={min} max={max} step={step} value={unset ? fallback : value} aria-valuetext={unset ? placeholder : undefined} aria-describedby={hint ? id + '-help' : undefined} data-testid={testId} onChange={event => onChange(event.target.value)} />{hint && <small id={id + '-help'}>{hint}</small>}</div>;
}
