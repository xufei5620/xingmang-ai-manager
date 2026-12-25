import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Info, TriangleAlert, X, XCircle } from 'lucide-react';
import { Progress } from './core';
import { AnimatePresence, MotionRoot, isDocumentReducedMotion, m, readMotionTimeScale, resolveMotionSpring, useInsideMotionRoot, useIsPresent } from './motion';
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
export type ToastItem = { id: number; text: string; tone: Tone; action?: ToastAction };
const ToastContext = createContext<{ show: (text: string, tone?: Tone, action?: ToastAction) => void }>({ show: () => undefined });
/** Same-copy toast deduplication: replace an active identical toast and reset its countdown while capping unique items to max (3). */
export function enqueueToast(current: readonly ToastItem[], next: ToastItem, max = 3): ToastItem[] {
  const deduped = current.filter(
    item => !(item.text === next.text && item.tone === next.tone && item.action?.label === next.action?.label),
  );
  return [...deduped.slice(-(max - 1)), next];
}
// 2.4s covers about a dozen characters at the ~5 characters per second a
// first-time user reads; every character beyond that buys 0.2s, capped so a
// long line cannot pin the corner of the window for good.
const toastBaseMs = 2400;
const toastBaseCharacters = 12;
const toastPerCharacterMs = 200;
const toastMaxMs = 10000;
function requiresManualDismissal(tone: Tone, withAction: boolean): boolean {
  return tone === 'warn' || tone === 'bad' || withAction;
}
// Warnings and errors usually tell the user what to do next, so they stay until
// dismissed (null) instead of racing the reader. So does a toast with a button:
// the reading time leaves nothing over for reaching the button.
export function toastDurationMs(text: string, tone: Tone = 'neutral', withAction = false): number | null {
  if (requiresManualDismissal(tone, withAction)) return null;
  const characters = Array.from(text.replace(/\s+/g, '')).length;
  return Math.min(toastMaxMs, toastBaseMs + Math.max(0, characters - toastBaseCharacters) * toastPerCharacterMs);
}
/**
 * 按住页面其他控件期间让提示条整体不接鼠标事件，防止按下与松开之间刚落位的新提示截走 mouseup/click；
 * 只有按下起点就在提示条内部（本体、操作按钮或关闭按钮）时才保持交互。
 */
export function bindToastPointerPassthrough(host: HTMLElement, win: Window = window, doc: Document = document): () => void {
  const outsidePointers = new Set<number>();
  let mouseDownOutside = false;
  let mouseReleaseTimer: number | null = null;

  function isInsideHost(target: EventTarget | null): boolean {
    if (!target || typeof (target as Node).nodeType !== 'number') return false;
    return host.contains(target as Node);
  }

  function clearReleaseTimer() {
    if (mouseReleaseTimer !== null) {
      win.clearTimeout(mouseReleaseTimer);
      mouseReleaseTimer = null;
    }
  }

  function sync() {
    if (mouseDownOutside || outsidePointers.size > 0) {
      host.dataset.pointerPassthrough = 'true';
    } else {
      delete host.dataset.pointerPassthrough;
    }
  }

  function reset() {
    clearReleaseTimer();
    outsidePointers.clear();
    mouseDownOutside = false;
    delete host.dataset.pointerPassthrough;
  }

  function onPointerDown(event: PointerEvent) {
    if (isInsideHost(event.target)) return;
    clearReleaseTimer();
    outsidePointers.add(event.pointerId);
    if (event.pointerType === 'mouse') mouseDownOutside = true;
    sync();
  }

  function onMouseDown(event: MouseEvent) {
    if (isInsideHost(event.target)) return;
    clearReleaseTimer();
    mouseDownOutside = true;
    sync();
  }

  function onPointerUp(event: PointerEvent) {
    outsidePointers.delete(event.pointerId);
    if (event.pointerType === 'mouse') {
      clearReleaseTimer();
      // pointerup 先于 mouseup -> click 派发：保留穿透直到随后的 mouseup，仅在丢失 mouseup 时兜底恢复。
      mouseReleaseTimer = win.setTimeout(() => {
        mouseReleaseTimer = null;
        mouseDownOutside = false;
        sync();
      }, 0);
      sync();
      return;
    }
    sync();
  }

  function onMouseUp(event: MouseEvent) {
    clearReleaseTimer();
    mouseDownOutside = false;
    if (event.buttons === 0) outsidePointers.clear();
    sync();
  }

  function onPointerCancel(event: PointerEvent) {
    clearReleaseTimer();
    outsidePointers.delete(event.pointerId);
    mouseDownOutside = false;
    sync();
  }

  function onPointerMove(event: PointerEvent) {
    if (!mouseDownOutside && outsidePointers.size === 0) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) reset();
  }

  function onVisibilityChange() {
    if (doc.hidden) reset();
  }

  win.addEventListener('pointerdown', onPointerDown, true);
  win.addEventListener('mousedown', onMouseDown, true);
  win.addEventListener('pointerup', onPointerUp, false);
  win.addEventListener('mouseup', onMouseUp, false);
  win.addEventListener('pointercancel', onPointerCancel, false);
  win.addEventListener('pointermove', onPointerMove, true);
  win.addEventListener('blur', reset, false);
  win.addEventListener('contextmenu', reset, true);
  win.addEventListener('dragend', reset, true);
  doc.addEventListener('visibilitychange', onVisibilityChange, false);

  return () => {
    reset();
    win.removeEventListener('pointerdown', onPointerDown, true);
    win.removeEventListener('mousedown', onMouseDown, true);
    win.removeEventListener('pointerup', onPointerUp, false);
    win.removeEventListener('mouseup', onMouseUp, false);
    win.removeEventListener('pointercancel', onPointerCancel, false);
    win.removeEventListener('pointermove', onPointerMove, true);
    win.removeEventListener('blur', reset, false);
    win.removeEventListener('contextmenu', reset, true);
    win.removeEventListener('dragend', reset, true);
    doc.removeEventListener('visibilitychange', onVisibilityChange, false);
  };
}
export function ToastProvider({ children, testId }: BaseProps & { children: ReactNode }) {
  const insideMotion = useInsideMotionRoot();
  const [items, setItems] = useState<ToastItem[]>([]);
  const sequence = useRef(0);
  const hostRef = useRef<HTMLDivElement>(null);
  const itemsCountRef = useRef(0);
  const latestIdRef = useRef<number | null>(null);
  itemsCountRef.current = items.length;
  const show = useCallback((text: string, tone: Tone = 'neutral', action?: ToastAction) => {
    const id = ++sequence.current;
    setItems(current => enqueueToast(current, { id, text, tone, action }));
  }, []);
  const dismiss = useCallback((id: number) => {
    setItems(current => current.filter(item => item.id !== id));
  }, []);
  const hidePopoverIfEmpty = useCallback(() => {
    const element = hostRef.current;
    if (itemsCountRef.current === 0 && element && typeof element.hidePopover === 'function' && element.matches(':popover-open')) {
      element.hidePopover();
    }
  }, []);
  useLayoutEffect(() => {
    const element = hostRef.current;
    if (!element) return;
    if (typeof element.showPopover !== 'function' || typeof element.hidePopover !== 'function') return;
    const newestId = items.length > 0 ? items[items.length - 1].id : null;
    const added = newestId !== null && (latestIdRef.current === null || newestId > latestIdRef.current);
    latestIdRef.current = newestId;
    if (items.length > 0) {
      element.setAttribute('popover', 'manual');
      if (!element.matches(':popover-open')) {
        element.showPopover();
      } else if (added) {
        // Re-promote to the top of the top-layer stack only when a new toast arrives
        // so dismissals do not interrupt in-flight layout or exit transitions.
        element.hidePopover();
        element.showPopover();
      }
    } else if (isDocumentReducedMotion() && element.matches(':popover-open')) {
      element.hidePopover();
    }
  }, [items]);
  useEffect(() => {
    const element = hostRef.current;
    if (!element) return;
    return bindToastPointerPassthrough(element);
  }, []);
  useEffect(() => () => {
    const element = hostRef.current;
    if (element && typeof element.hidePopover === 'function' && element.matches(':popover-open')) element.hidePopover();
  }, []);
  // 右下角的按钮不能在按下和松开之间被到期的短提示挪走。只分组显示，去重和淘汰仍按到达顺序。
  const temporary: ToastItem[] = [];
  const persistent: ToastItem[] = [];
  for (const item of items) {
    if (requiresManualDismissal(item.tone, Boolean(item.action))) persistent.push(item);
    else temporary.push(item);
  }
  const content = (
    <ToastContext.Provider value={{ show }}>
      {children}
      <div ref={hostRef} className="xm-toasts" data-testid={testId} aria-live="polite" aria-atomic="false">
        <AnimatePresence initial={false} onExitComplete={hidePopoverIfEmpty}>
          {temporary.concat(persistent).map(item => (
            <TimedToast
              key={item.id}
              id={item.id}
              text={item.text}
              tone={item.tone}
              action={item.action}
              onDismiss={dismiss}
            />
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
  return insideMotion ? content : <MotionRoot>{content}</MotionRoot>;
}
// Each toast owns its countdown so hovering one pauses only that one; the
// remaining time survives the pause instead of restarting from the full length.
function TimedToast({ id, text, tone, action, onDismiss }: { id: number; text: string; tone: Tone; action?: ToastAction; onDismiss: (id: number) => void }) {
  const isPresent = useIsPresent();
  const [paused, setPaused] = useState(false);
  const remaining = useRef(toastDurationMs(text, tone, Boolean(action)));
  const dismissSelf = useCallback(() => { onDismiss(id); }, [id, onDismiss]);
  useEffect(() => {
    if (!isPresent || paused || remaining.current === null) return;
    const startedAt = Date.now();
    const timer = window.setTimeout(dismissSelf, remaining.current);
    return () => {
      window.clearTimeout(timer);
      if (remaining.current !== null) remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt));
    };
  }, [isPresent, paused, dismissSelf]);
  const sticky = remaining.current === null;
  const reduced = isDocumentReducedMotion();
  const scale = readMotionTimeScale();
  const spring = resolveMotionSpring('toast');
  const exitTransition = reduced
    ? { duration: 0 }
    : { duration: 0.14 * scale, ease: [0.4, 0, 1, 1] as const };
  const t = useUiText();
  const Mark = tone === 'ok' ? Check : tone === 'warn' || tone === 'bad' ? TriangleAlert : Info;
  // Keep initial x=0, scale=1, y=8 so frame 0 hugs the 16px right edge and clears the status bar.
  return (
    <m.div
      layout="position"
      className={'xm-toast xm-tone-' + tone + (isPresent ? '' : ' is-exiting')}
      role={isPresent ? 'status' : undefined}
      aria-hidden={!isPresent || undefined}
      style={{ transformOrigin: 'right bottom' }}
      initial={reduced ? { opacity: 1, y: 0 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, y: 4, scale: 0.97, transition: exitTransition }}
      transition={{
        layout: spring,
        y: spring,
        opacity: reduced ? { duration: 0 } : { duration: 0.16 * scale, ease: [0.22, 1, 0.36, 1] as const },
      }}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Mark size={15} strokeWidth={2.3} aria-hidden="true" />
      <span>{text}</span>
      {action && (
        <button className="xm-toast-action" onClick={() => action.onSelect(dismissSelf)} type="button">
          {action.label}
        </button>
      )}
      {sticky && (
        <button className="xm-toast-close" aria-label={t('close')} onClick={dismissSelf} type="button">
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </m.div>
  );
}
// v4: the mark mirrors the tone (done, heads-up, needs attention) so a toast in
// the corner of the eye says which kind it is before it is read.
export function Toast({ text, tone = 'neutral', exiting = false, action, onDismiss, onPause, onResume, testId }: BaseProps & { text: ReactNode; tone?: Tone; exiting?: boolean; action?: { label: string; onClick: () => void }; onDismiss?: () => void; onPause?: () => void; onResume?: () => void }) {
  const t = useUiText(); const Mark = tone === 'ok' ? Check : tone === 'warn' || tone === 'bad' ? TriangleAlert : Info;
  return <div className={'xm-toast xm-tone-' + tone + (exiting ? ' is-exiting' : '')} data-testid={testId} role="status" onMouseEnter={onPause} onMouseLeave={onResume} onFocus={onPause} onBlur={onResume}><Mark size={15} strokeWidth={2.3} aria-hidden="true" /><span>{text}</span>{action && <button className="xm-toast-action" onClick={action.onClick} type="button">{action.label}</button>}{onDismiss && <button className="xm-toast-close" aria-label={t('close')} onClick={onDismiss} type="button"><X size={14} aria-hidden="true" /></button>}</div>;
}
export function useToast() { return useContext(ToastContext); }
