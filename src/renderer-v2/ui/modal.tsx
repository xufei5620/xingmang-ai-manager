import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { TriangleAlert, X } from 'lucide-react';
import { Button } from './core';
import { focusable, useUiText, type BaseProps } from './shared';

// UI v4.0: the title row is the title and the close button only; a subtitle, when a caller still
// passes one, is a quiet line under it. Closing with unsaved changes no longer swaps the form for a
// confirmation page: the form stays in view and a bar replaces the footer, so the user can see what
// they would lose. Asking to close again while the bar is up shakes it instead of stacking a second ask.
// headless: no visible title row or close button; the title stays as the accessible name and the box
// pins near the top so a growing result list never moves it (the command palette). Esc and the
// backdrop still close it. closeTestId: a dialog whose own Cancel/Back button the × replaced keeps
// that button's test id on the ×.
// A drawer is not modal: the list behind it stays usable, so picking another row swaps the drawer's
// content instead of closing it. It sits in the top layer as a manual popover so dialogs and menus
// still stack above it, takes no backdrop and keeps no focus trap; Esc still closes it unless the key
// belongs to a text field outside it.
// A Cancel button in the footer, or a link that leaves the dialog for another page, asks to close the
// same way the × does: with unsaved changes it raises the leave bar instead of closing at once. after
// runs only once the dialog has really closed (straight away, or when 不保存 is picked); 继续编辑 drops it.
const DialogCloseContext = createContext<(after?: () => void) => void>(() => undefined);
// Modal dialogs React holds open, in the order they were shown: the last one still [open] is on top and
// owns an Esc that lands outside every dialog.
const openDialogs: HTMLElement[] = [];
export function useDialogClose() { return useContext(DialogCloseContext); }
export type ModalProps = BaseProps & { open: boolean; title: ReactNode; subtitle?: ReactNode; onClose: () => void; notice?: ReactNode; footer?: ReactNode; dirty?: boolean; initialFocus?: RefObject<HTMLElement | null>; children?: ReactNode; busy?: boolean; headless?: boolean; closeTestId?: string };
function outsideDialogBounds(element: HTMLElement, clientX: number, clientY: number) {
  const bounds = element.getBoundingClientRect();
  return clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY > bounds.bottom;
}
function modalExitMs(baseMs = 130) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return 0;
  const root = document.documentElement;
  if (root.dataset.reducedMotion === 'true' || root.dataset.systemReducedMotion === 'true' || root.dataset.reduceMotion === '1') return 0;
  const style = getComputedStyle(root);
  const scale = Number.parseFloat(style.getPropertyValue('--motion-scale')) || 1;
  const rawExit = Number.parseFloat(style.getPropertyValue('--motion-exit-base'));
  const exitBase = Number.isFinite(rawExit) && rawExit > 0 ? rawExit : baseMs;
  return Math.max(0, Math.round(exitBase * scale) + 16);
}
function Modal({ open, title, subtitle, onClose, notice, footer, dirty, initialFocus, children, testId, busy, headless, closeTestId, kind, width = 480 }: ModalProps & { kind: 'dialog' | 'drawer'; width?: 480 | 640 }) {
  const ref = useRef<HTMLElement | null>(null); const returnFocus = useRef<HTMLElement | null>(null); const content = useRef<HTMLDivElement>(null); const bodyRef = useRef<HTMLDivElement>(null); const backdropDown = useRef(false);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const exiting = mounted && !open;
  const frozenInner = useRef<ReactNode>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false); const [nudge, setNudge] = useState(0); const [scrollEdge, setScrollEdge] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false }); const titleId = useId(); const subtitleId = useId(); const t = useUiText();
  const current = useRef({ onClose, dirty, busy, confirmDiscard }); current.current = { onClose, dirty, busy, confirmDiscard };
  const modal = kind === 'dialog'; const setNode = useCallback((node: HTMLElement | null) => { ref.current = node; }, []);
  const pendingAfter = useRef<(() => void) | null>(null);
  // The second click of the double click that opened this dialog (or closed the one above it) lands
  // wherever the pointer already was: outside, where it used to close the dialog again before anyone saw
  // it, or on a button inside. A run of clicks that did not start in this dialog is not meant for it.
  const ownPresses = useRef(false);
  const straysIn = useCallback((event: { detail: number; target: EventTarget | null }) => event.detail > 1 && !ownPresses.current
    && event.target instanceof Element && event.target.closest('dialog') === ref.current, []);
  useLayoutEffect(() => {
    if (!open || !modal) return;
    ownPresses.current = false;
    const track = (event: MouseEvent) => {
      if (event.detail <= 1) ownPresses.current = event.target instanceof Element && event.target.closest('dialog') === ref.current;
      // Keep the caret in the field the dialog has just focused.
      else if (straysIn(event)) event.preventDefault();
    };
    document.addEventListener('mousedown', track, true);
    return () => document.removeEventListener('mousedown', track, true);
  }, [open, modal, straysIn]);
  const requestClose = useCallback((after?: () => void) => {
    if (current.current.busy) return;
    if (!current.current.dirty) { current.current.onClose(); after?.(); }
    else if (current.current.confirmDiscard) setNudge(value => value + 1);
    else { pendingAfter.current = after ?? null; setConfirmDiscard(true); }
  }, []);
  // Keep editing hands focus back in the same commit that removes the bar, so a quick second Esc or Tab
  // acts on the form rather than on the button that just went away.
  const refocusForm = useRef(false);
  const cancelDiscard = useCallback(() => { refocusForm.current = true; pendingAfter.current = null; setConfirmDiscard(false); setNudge(0); }, []);
  useLayoutEffect(() => {
    const element = ref.current; if (!element || !open) return;
    const focusFirst = () => (initialFocus?.current ?? focusable(element).find(item => item.dataset.modalClose !== 'true') ?? element).focus();
    returnFocus.current = null;
    // A page the user has left stays mounted under a hidden (and inert) wrapper, and so does a dialog
    // left open on it, or one it opens while it is in the background. A modal <dialog> under such a
    // wrapper draws nothing yet still blocks the whole document: the tray, a notification or ⌘, could
    // switch pages and leave a window that ignores every click (0.2.24 NT-0). So while anything above
    // it is hidden or inert the dialog steps out of the top layer, keeping React's open state and the
    // draft, and steps back in when the page comes back, focus where it was. Dialogs come back in the
    // order they first opened (observers are told in the order they started observing), so a confirm
    // stays above the dialog it was raised from. Only a dialog this stepped out comes back here; one the
    // browser closed on its own is the close handler's (reopen, below), not some unrelated attribute change's.
    let observer: MutationObserver | null = null; let shown = false; let stepped = false;
    if (element instanceof HTMLDialogElement) {
      let resume: HTMLElement | null = null;
      const sync = () => {
        const concealed = Boolean(element.parentElement?.closest('[hidden], [inert]'));
        if (concealed) {
          if (!element.open) return;
          resume = document.activeElement instanceof HTMLElement && element.contains(document.activeElement) ? document.activeElement : null;
          stepped = true; element.close();
        } else if (!element.open && (!shown || stepped)) {
          if (!shown) returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          element.showModal();
          if (resume?.isConnected && element.contains(resume)) resume.focus(); else focusFirst();
          shown = true; stepped = false; resume = null;
        }
      };
      sync();
      observer = new MutationObserver(sync);
      observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden', 'inert'] });
    } else {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      element.setAttribute('popover', 'manual'); if (!element.matches(':popover-open')) element.showPopover(); focusFirst(); shown = true;
    }
    // Picking another row while the drawer is open: closing it returns focus to that row, not the first one.
    const track = (event: FocusEvent) => { if (event.target instanceof HTMLElement && !element.contains(event.target)) returnFocus.current = event.target; };
    // A dialog that closes while React still has it open (Chromium gave up letting the page veto an Esc
    // it never saw) comes straight back: off screen but "open" is a dialog nobody can reopen. Not inside
    // a hidden or inert page, though: there it would be a modal nobody can see, locking the whole window.
    const reopen = () => { if (element instanceof HTMLDialogElement && element.isConnected && !element.open && !element.parentElement?.closest('[hidden], [inert]')) { element.showModal(); element.focus(); } };
    if (modal) { openDialogs.push(element); element.addEventListener('close', reopen); } else document.addEventListener('focusin', track);
    return () => {
      observer?.disconnect();
      if (modal) { element.removeEventListener('close', reopen); const index = openDialogs.lastIndexOf(element); if (index >= 0) openDialogs.splice(index, 1); }
      else document.removeEventListener('focusin', track);
      // Focus already taken over outside a drawer (a row, a search box) stays there when it closes. A
      // dialog that closes while its page is out of sight leaves focus wherever the user now is.
      const active = document.activeElement; const owned = modal || !active || active === document.body || element.contains(active);
      if (element instanceof HTMLDialogElement) { if (element.open) element.close(); } else if (element.matches(':popover-open')) element.hidePopover();
      if (shown && !stepped && owned && returnFocus.current?.isConnected) returnFocus.current.focus();
    };
  }, [open, initialFocus, modal]);
  useEffect(() => {
    if (!open || modal) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector(':modal')) return;
      if (event.target instanceof Element && !ref.current?.contains(event.target) && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault(); requestClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, modal, requestClose]);
  useEffect(() => {
    if (!open || !modal) return;
    // A busy dialog disables the button that was just pressed, and focus drops out of the dialog onto the
    // page, where the dialog's own keydown handler never sees Esc. Left alone, that Esc becomes a close
    // request Chromium only lets the page veto a few times in a row, so the dialog vanishes while React
    // still holds it open (the login box then never comes back). Catch it here instead: only when focus
    // is outside every open dialog, only for the dialog on top, and not while a modal this file did not
    // show (the required-update gate) is up, since that one may be the one on top.
    const escape = (event: KeyboardEvent) => {
      const element = ref.current;
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !element) return;
      if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
      const shown = openDialogs.filter(node => node.matches('dialog[open]'));
      if (shown[shown.length - 1] !== element || !Array.from(document.querySelectorAll<HTMLElement>(':modal')).every(node => openDialogs.includes(node))) return;
      event.preventDefault(); element.focus();
      if (current.current.confirmDiscard) cancelDiscard(); else requestClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [open, modal, requestClose, cancelDiscard]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element) element.inert = exiting;
  }, [exiting, mounted]);
  useEffect(() => {
    if (open || !mounted) return;
    const duration = modalExitMs(130);
    if (duration <= 0) { setMounted(false); return; }
    const timer = window.setTimeout(() => setMounted(false), duration);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);
  useEffect(() => { if (!open) { setConfirmDiscard(false); setNudge(0); pendingAfter.current = null; backdropDown.current = false; } }, [open]);
  useLayoutEffect(() => {
    if (confirmDiscard) ref.current?.querySelector<HTMLButtonElement>('[data-keep-editing]')?.focus();
    else if (refocusForm.current) { refocusForm.current = false; (initialFocus?.current ?? (content.current && focusable(content.current)[0]) ?? ref.current)?.focus(); }
  }, [confirmDiscard, nudge, initialFocus]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!open || !body) { setScrollEdge({ top: false, bottom: false }); return; }
    const syncEdge = () => {
      const top = body.scrollTop > 2;
      const bottom = body.scrollHeight - body.clientHeight - body.scrollTop > 2;
      setScrollEdge(prev => prev.top === top && prev.bottom === bottom ? prev : { top, bottom });
    };
    const observer = new ResizeObserver(syncEdge);
    const observeChildren = () => {
      observer.disconnect();
      observer.observe(body);
      for (const child of body.children) observer.observe(child);
    };
    observeChildren();
    syncEdge();
    const mutation = new MutationObserver(() => { observeChildren(); syncEdge(); });
    mutation.observe(body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden'] });
    const handleToggle = (event: Event) => {
      syncEdge();
      const target = event.target;
      if (target instanceof HTMLDetailsElement && target.open) {
        requestAnimationFrame(() => {
          syncEdge();
          const bodyRect = body.getBoundingClientRect();
          const detailRect = target.getBoundingClientRect();
          if (detailRect.bottom > bodyRect.bottom) {
            body.scrollTop += Math.min(detailRect.bottom - bodyRect.bottom + 12, detailRect.top - bodyRect.top);
          }
        });
      }
    };
    body.addEventListener('scroll', syncEdge, { passive: true });
    body.addEventListener('toggle', handleToggle, true);
    window.addEventListener('resize', syncEdge, { passive: true });
    return () => {
      observer.disconnect();
      mutation.disconnect();
      body.removeEventListener('scroll', syncEdge);
      body.removeEventListener('toggle', handleToggle, true);
      window.removeEventListener('resize', syncEdge);
    };
  }, [open, children]);
  if (!mounted) { frozenInner.current = null; return null; }
  const discard = () => { const after = pendingAfter.current; pendingAfter.current = null; setConfirmDiscard(false); onClose(); after?.(); };
  const className = 'xm-modal xm-' + kind + ' xm-dialog-' + width + (headless ? ' xm-dialog-headless' : '');
  const inner = <>
    {headless ? <h2 id={titleId} className="xm-visually-hidden">{title}</h2> : <header><h2 id={titleId}>{title}</h2><button type="button" data-modal-close="true" className="xm-icon-btn" aria-label={t('close')} onClick={() => requestClose()} disabled={busy} data-testid={closeTestId}><X size={16} aria-hidden="true" /></button></header>}
    {!headless && subtitle && <p id={subtitleId} className="xm-dialog-sub">{subtitle}</p>}
    <div ref={content} className="xm-modal-content"><div ref={bodyRef} className="xm-dialog-body" data-scroll-top={scrollEdge.top ? 'true' : undefined} data-scroll-bottom={scrollEdge.bottom ? 'true' : undefined}>{children}</div>{notice && <div className="xm-dialog-notice">{notice}</div>}{footer && <footer hidden={confirmDiscard}>{footer}</footer>}</div>
    {confirmDiscard && <div key={nudge} className={'xm-leave-bar' + (nudge ? ' is-nudged' : '')} role="alert"><TriangleAlert size={15} aria-hidden="true" /><span>{t('discardTitle')}</span><Button size="sm" variant="secondary" data-keep-editing="true" onClick={cancelDiscard}>{t('keepEditing')}</Button><Button size="sm" variant="danger" onClick={discard}>{t('discard')}</Button></div>}
  </>;
  if (open) frozenInner.current = inner;
  const renderedInner = exiting ? frozenInner.current : inner;
  const provided = <DialogCloseContext.Provider value={requestClose}>{renderedInner}</DialogCloseContext.Provider>;
  if (!modal) return <div ref={setNode} role={exiting ? undefined : 'dialog'} className={className} data-testid={exiting ? undefined : testId} data-exiting={exiting ? 'true' : undefined} aria-hidden={exiting ? 'true' : undefined} tabIndex={-1} aria-labelledby={titleId} aria-describedby={subtitle ? subtitleId : undefined}>{provided}</div>;
  return <dialog ref={setNode} className={className} data-testid={exiting ? undefined : testId} data-exiting={exiting ? 'true' : undefined} aria-hidden={exiting ? 'true' : undefined} tabIndex={-1} aria-modal={exiting ? undefined : 'true'} aria-labelledby={titleId} aria-describedby={subtitle ? subtitleId : undefined} onCancel={event => { event.preventDefault(); if (confirmDiscard) cancelDiscard(); else requestClose(); }} onPointerDown={event => {
    backdropDown.current = event.target === event.currentTarget && !busy && outsideDialogBounds(event.currentTarget, event.clientX, event.clientY);
  }} onClickCapture={event => {
    if (straysIn(event)) { event.preventDefault(); event.stopPropagation(); }
  }} onClick={event => {
    const startedOutside = backdropDown.current;
    backdropDown.current = false;
    // Nor does the second click of a double click inside: the first may have swapped in a shorter step.
    if (!startedOutside || event.detail > 1 || event.target !== event.currentTarget || busy) return;
    if (outsideDialogBounds(event.currentTarget, event.clientX, event.clientY)) requestClose();
  }} onKeyDown={event => {
    // Chromium lets a page veto only so many Esc close requests in a row; past that the cancel event
    // can no longer be prevented and the <dialog> closes behind React's back, dropping the draft and
    // leaving the caller still "open". Handling Esc on keydown keeps every press ours. A search field
    // with text keeps its own first Esc, which clears it without asking the dialog to close.
    if (event.key === 'Escape') {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (event.target instanceof HTMLInputElement && event.target.type === 'search' && event.target.value) return;
      event.preventDefault(); if (confirmDiscard) cancelDiscard(); else requestClose(); return;
    }
    if (event.key !== 'Tab') return;
    const targets = focusable(event.currentTarget);
    const first = targets[0]; const last = targets[targets.length - 1];
    if (!first) { event.preventDefault(); ref.current?.focus(); }
    else if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }}>{provided}</dialog>;
}
export function Dialog(props: ModalProps & { width?: 480 | 640 }) { return <Modal {...props} kind="dialog" />; }
export function Drawer(props: ModalProps) { return <Modal {...props} kind="drawer" />; }
export function Confirm({ open = true, title, body, okLabel, cancelLabel, danger, requireAck, ackLabel, onOk, onClose, loading, testId }: BaseProps & { open?: boolean; title: ReactNode; body: ReactNode; okLabel: string; cancelLabel?: string; danger?: boolean; requireAck?: boolean; ackLabel?: string; onOk: () => void; onClose?: () => void; loading?: boolean }) {
  const [ack, setAck] = useState(false); const [dismissed, setDismissed] = useState(false); const t = useUiText(); const initial = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!open) { setAck(false); setDismissed(false); } }, [open]);
  const close = () => { if (loading) return; if (onClose) onClose(); else setDismissed(true); };
  return <Dialog open={open && !dismissed} title={title} onClose={close} initialFocus={initial} busy={loading} testId={testId} footer={<><Button ref={initial} onClick={close} disabled={loading}>{cancelLabel ?? t('cancel')}</Button><Button variant={danger ? 'danger' : 'primary'} disabled={Boolean(requireAck && !ack)} loading={loading} onClick={onOk}>{okLabel}</Button></>}>{body}{requireAck && <label className="xm-ack"><input type="checkbox" className="xm-checkbox" checked={ack} onChange={event => setAck(event.target.checked)} />{ackLabel ?? t('acknowledge')}</label>}</Dialog>;
}
