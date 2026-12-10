import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Info, TriangleAlert, X, XCircle } from 'lucide-react';
import { Progress } from './core';
import { useUiText, type BaseProps, type Icon, type Tone } from './shared';

// Errors and warnings always wear the same mark (red circled cross, amber
// triangle) whatever icon the caller picked: the mark is how a reader tells a
// failure from an ordinary explanation before reading a word of it.
export function Notice({ tone, icon = Info, title, body, actions, onDismiss, progress, testId }: BaseProps & { tone: Tone; icon?: Icon; title: ReactNode; body: ReactNode; actions?: ReactNode; onDismiss?: () => void; progress?: number }) {
  const t = useUiText(); const Icon = tone === 'bad' ? XCircle : tone === 'warn' ? TriangleAlert : icon;
  return <aside className={'xm-notice xm-tone-' + tone} data-testid={testId} role={tone === 'bad' ? 'alert' : 'status'}><Icon size={18} aria-hidden="true" /><div><strong>{title}</strong><div className="xm-notice-body">{body}</div>{actions && <div className="xm-notice-actions">{actions}</div>}{typeof progress === 'number' && <Progress value={progress} />}</div>{onDismiss && <button className="xm-icon-btn" aria-label={t('close')} onClick={onDismiss} type="button"><X size={16} aria-hidden="true" /></button>}</aside>;
}
// One button on a toast, for a line whose whole point is a thing to copy or open
// (the invite code a signed-in user just clicked a link for). The handler gets
// the toast's own dismiss so it closes only once the action worked; a failed
// copy leaves the line up for the reader to select by hand.
export type ToastAction = { label: string; onSelect: (dismiss: () => void) => void };
type ToastItem = { id: number; text: string; tone: Tone; action?: ToastAction };
const ToastContext = createContext<{ show: (text: string, tone?: Tone, action?: ToastAction) => void }>({ show: () => undefined });
// 2.4s covers about a dozen characters at the ~5 characters per second a
// first-time user reads; every character beyond that buys 0.2s, capped so a
// long line cannot pin the corner of the window for good.
const toastBaseMs = 2400;
const toastBaseCharacters = 12;
const toastPerCharacterMs = 200;
const toastMaxMs = 10000;
// Warnings and errors usually tell the user what to do next, so they stay until
// dismissed (null) instead of racing the reader. So does a toast with a button:
// the reading time leaves nothing over for reaching the button.
export function toastDurationMs(text: string, tone: Tone = 'neutral', withAction = false): number | null {
  if (tone === 'warn' || tone === 'bad' || withAction) return null;
  const characters = Array.from(text.replace(/\s+/g, '')).length;
  return Math.min(toastMaxMs, toastBaseMs + Math.max(0, characters - toastBaseCharacters) * toastPerCharacterMs);
}
export function ToastProvider({ children, testId }: BaseProps & { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]); const sequence = useRef(0); const hostRef = useRef<HTMLDivElement>(null);
  const show = useCallback((text: string, tone: Tone = 'neutral', action?: ToastAction) => {
    const id = ++sequence.current; setItems(current => [...current.slice(-2), { id, text, tone, action }]);
  }, []);
  const dismiss = useCallback((id: number) => { setItems(current => current.filter(item => item.id !== id)); }, []);
  useLayoutEffect(() => {
    const element = hostRef.current;
    if (!element) return;
    if (typeof element.showPopover !== 'function' || typeof element.hidePopover !== 'function') return;
    if (items.length > 0) {
      element.setAttribute('popover', 'manual');
      if (element.matches(':popover-open')) element.hidePopover();
      element.showPopover();
    } else if (element.matches(':popover-open')) {
      element.hidePopover();
    }
  }, [items]);
  useEffect(() => () => {
    const element = hostRef.current;
    if (element && typeof element.hidePopover === 'function' && element.matches(':popover-open')) element.hidePopover();
  }, []);
  return <ToastContext.Provider value={{ show }}>{children}<div ref={hostRef} className="xm-toasts" data-testid={testId} aria-live="polite" aria-atomic="false">{items.map(item => <TimedToast key={item.id} id={item.id} text={item.text} tone={item.tone} action={item.action} onDismiss={dismiss} />)}</div></ToastContext.Provider>;
}
// Each toast owns its countdown so hovering one pauses only that one; the
// remaining time survives the pause instead of restarting from the full length.
function TimedToast({ id, text, tone, action, onDismiss }: { id: number; text: string; tone: Tone; action?: ToastAction; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false); const [exiting, setExiting] = useState(false); const remaining = useRef(toastDurationMs(text, tone, Boolean(action)));
  const exitTimer = useRef<number | undefined>(undefined);
  const triggerDismiss = useCallback(() => {
    const root = document.documentElement;
    const reduced = root.dataset.reducedMotion === 'true' || root.dataset.systemReducedMotion === 'true' || root.dataset.reduceMotion === '1';
    if (reduced) { onDismiss(id); return; }
    setExiting(true);
    const scale = Number.parseFloat(getComputedStyle(root).getPropertyValue('--motion-scale')) || 1;
    exitTimer.current = window.setTimeout(() => onDismiss(id), Math.round(135 * scale));
  }, [id, onDismiss]);
  useEffect(() => () => { if (exitTimer.current !== undefined) window.clearTimeout(exitTimer.current); }, []);
  useEffect(() => {
    if (paused || exiting || remaining.current === null) return;
    const startedAt = Date.now(); const timer = window.setTimeout(triggerDismiss, remaining.current);
    return () => { window.clearTimeout(timer); if (remaining.current !== null) remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt)); };
  }, [exiting, paused, triggerDismiss]);
  const sticky = remaining.current === null;
  return <Toast text={text} tone={tone} exiting={exiting} action={action && { label: action.label, onClick: () => action.onSelect(triggerDismiss) }} onDismiss={sticky ? triggerDismiss : undefined} onPause={() => setPaused(true)} onResume={() => setPaused(false)} />;
}
// v4: the mark mirrors the tone (done, heads-up, needs attention) so a toast in
// the corner of the eye says which kind it is before it is read.
export function Toast({ text, tone = 'neutral', exiting = false, action, onDismiss, onPause, onResume, testId }: BaseProps & { text: ReactNode; tone?: Tone; exiting?: boolean; action?: { label: string; onClick: () => void }; onDismiss?: () => void; onPause?: () => void; onResume?: () => void }) {
  const t = useUiText(); const Mark = tone === 'ok' ? Check : tone === 'warn' || tone === 'bad' ? TriangleAlert : Info;
  return <div className={'xm-toast xm-tone-' + tone + (exiting ? ' is-exiting' : '')} data-testid={testId} role="status" onMouseEnter={onPause} onMouseLeave={onResume} onFocus={onPause} onBlur={onResume}><Mark size={15} strokeWidth={2.3} aria-hidden="true" /><span>{text}</span>{action && <button className="xm-toast-action" onClick={action.onClick} type="button">{action.label}</button>}{onDismiss && <button className="xm-toast-close" aria-label={t('close')} onClick={onDismiss} type="button"><X size={14} aria-hidden="true" /></button>}</div>;
}
export function useToast() { return useContext(ToastContext); }
