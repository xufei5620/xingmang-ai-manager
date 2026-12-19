import { cloneElement, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from 'react';
import { Check, MoreHorizontal, RefreshCw, X } from 'lucide-react';
import { focusable, useUiText, type BaseProps, type Icon } from './shared';
import { Button } from './core';

type TriggerProps = { onClick?: (event: MouseEvent) => void; 'aria-expanded'?: boolean; 'aria-controls'?: string; 'aria-haspopup'?: 'menu' | 'dialog' };
function Trigger({ anchor, open, id, kind, label, toggle }: { anchor: ReactNode; open: boolean; id: string; kind: 'menu' | 'dialog'; label: string; toggle: () => void }) {
  if (isValidElement<TriggerProps>(anchor) && (anchor.type === Button || anchor.type === 'button')) {
    return cloneElement(anchor as ReactElement<TriggerProps>, { 'aria-expanded': open, 'aria-controls': open ? id : undefined, 'aria-haspopup': kind, onClick: event => { anchor.props.onClick?.(event); if (!event.defaultPrevented) toggle(); } });
  }
  return <button type="button" className="xm-icon-btn" aria-label={label} aria-expanded={open} aria-controls={open ? id : undefined} aria-haspopup={kind} onClick={toggle}>{anchor ?? <MoreHorizontal size={18} aria-hidden="true" />}</button>;
}
function floatingExitMs(baseMs = 130) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return 0;
  const root = document.documentElement;
  if (root.dataset.reducedMotion === 'true' || root.dataset.systemReducedMotion === 'true' || root.dataset.reduceMotion === '1') return 0;
  const style = getComputedStyle(root);
  const scale = Number.parseFloat(style.getPropertyValue('--motion-scale')) || 1;
  const rawExit = Number.parseFloat(style.getPropertyValue('--motion-exit-base'));
  const exitBase = Number.isFinite(rawExit) && rawExit > 0 ? rawExit : baseMs;
  return Math.max(0, Math.round(exitBase * scale) + 16);
}
// align: which edge of the trigger the panel lines up with. A picker at the left end of a toolbar opens
// along its left edge, so the list reads from where the eye already is.
function useFloating(open: boolean, onClose?: () => void, align: 'start' | 'end' = 'end') {
  const anchor = useRef<HTMLSpanElement>(null); const panel = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const exiting = mounted && !open;
  const [position, setPosition] = useState<CSSProperties>({ visibility: 'hidden' });
  const [side, setSide] = useState<'bottom' | 'top'>('bottom');
  const latest = useRef(onClose); latest.current = onClose;
  useLayoutEffect(() => {
    if (!open || !panel.current || !anchor.current) return;
    const element = panel.current; element.setAttribute('popover', 'manual'); if (!element.matches(':popover-open')) element.showPopover();
    const place = () => {
      const trigger = anchor.current!.getBoundingClientRect();
      const width = element.offsetWidth || element.getBoundingClientRect().width;
      const height = element.offsetHeight || element.getBoundingClientRect().height;
      const spaceBelow = Math.max(0, window.innerHeight - trigger.bottom - 14);
      const spaceAbove = Math.max(0, trigger.top - 14);
      const openAbove = height > spaceBelow && spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.floor(openAbove ? spaceAbove : spaceBelow));
      const usedHeight = Math.min(height, maxHeight);
      const left = Math.max(8, Math.min(align === 'start' ? trigger.left : trigger.right - width, window.innerWidth - width - 8));
      const top = openAbove ? Math.max(8, trigger.top - usedHeight - 6) : Math.min(trigger.bottom + 6, Math.max(8, window.innerHeight - usedHeight - 8));
      setSide(openAbove ? 'top' : 'bottom');
      setPosition({ left, top, maxHeight, visibility: 'visible' });
    };
    place(); const observer = new ResizeObserver(place); observer.observe(element);
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); if (element.matches(':popover-open')) element.hidePopover(); };
  }, [open, align]);
  useLayoutEffect(() => {
    if (panel.current) panel.current.inert = exiting;
  }, [exiting, mounted]);
  useEffect(() => {
    if (open || !mounted) return;
    const duration = floatingExitMs(130);
    if (duration <= 0) { setMounted(false); setPosition({ visibility: 'hidden' }); return; }
    const timer = window.setTimeout(() => { setMounted(false); setPosition({ visibility: 'hidden' }); }, duration);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !anchor.current?.contains(event.target) && !panel.current?.contains(event.target)) latest.current?.(); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);
  const restore = () => anchor.current?.querySelector<HTMLButtonElement>('button')?.focus();
  return { anchor, panel, position, side, align, mounted, exiting, restore };
}
// description: a second, quieter line under the label. checked: the item is one of a set of choices
// (menuitemradio) and this says whether it is the current one; leaving it out keeps a plain menuitem.
// hint: a quiet word after the label (「在用」「未安装」), read out with it.
export type MenuItem = { label: string; hint?: string; icon?: Icon; danger?: boolean; disabled?: boolean; testId?: string; description?: string; checked?: boolean; title?: string; onSelect: () => void };
// A line of explanation between items; not focusable and not a choice.
export type MenuNote = { note: string };
function isMenuNote(item: MenuItem | MenuNote): item is MenuNote { return 'note' in item; }
// A row-level overflow trigger reads as a bare "more" button to a screen reader,
// so the label is required rather than defaulted: twenty key rows each offering
// "revoke" behind an unnamed menu is indistinguishable by ear.
// heading: a line above the items saying what picking one does (「把这把密钥写进」); not focusable.
export function Menu({ items, anchor, testId, label, heading, align, panelClassName }: BaseProps & { items: Array<MenuItem | MenuNote | 'divider'> | 'divider'; anchor: ReactNode; label: string; heading?: string; align?: 'start' | 'end'; panelClassName?: string }) {
  const [open, setOpen] = useState(false); const id = useId();
  const float = useFloating(open, () => setOpen(false), align); const search = useRef({ text: '', at: 0 });
  const entries = items === 'divider' ? [] : items;
  const close = (restore = true) => { setOpen(false); if (restore) float.restore(); };
  useEffect(() => { if (open && float.position.visibility === 'visible' && float.panel.current) focusable(float.panel.current)[0]?.focus(); }, [open, float.position.visibility]);
  return <span className="xm-menu" data-testid={testId} ref={float.anchor}><Trigger anchor={anchor} open={open} id={id} kind="menu" label={label} toggle={() => setOpen(value => !value)} />{float.mounted && <div id={id} ref={float.panel} className={panelClassName ? 'xm-menu-pop ' + panelClassName : 'xm-menu-pop'} data-side={float.side} data-align={float.align} data-exiting={float.exiting ? 'true' : undefined} aria-hidden={float.exiting ? 'true' : undefined} style={float.position} role={float.exiting ? undefined : 'menu'} aria-label={label} onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    const options = focusable(event.currentTarget); const current = options.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === 'Tab') { close(); }
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); event.stopPropagation(); const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length; options[index]?.focus();
    } else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault(); const now = Date.now(); search.current.text = now - search.current.at > 600 ? event.key : search.current.text + event.key; search.current.at = now;
      const candidate = options.find(item => item.textContent?.trim().toLocaleLowerCase().startsWith(search.current.text.toLocaleLowerCase())); candidate?.focus();
    }
  }}>{heading && <div className="xm-menu-heading" role="presentation">{heading}</div>}{entries.map((item, index) => item === 'divider' ? <hr role="separator" key={'divider-' + index} /> : isMenuNote(item) ? <p className="xm-menu-note" key={'note-' + index}>{item.note}</p> : <button className={[item.danger ? 'is-danger' : '', item.description ? 'has-description' : ''].filter(Boolean).join(' ') || undefined} disabled={item.disabled} data-testid={item.testId} title={item.title} key={index} onClick={() => { close(); item.onSelect(); }} role={item.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={item.checked} type="button">{item.checked !== undefined && <span className={item.checked ? 'xm-menu-radio is-on' : 'xm-menu-radio'} aria-hidden="true" />}{item.icon && <item.icon size={16} aria-hidden="true" />}{item.description ? <span className="xm-menu-text"><span>{item.label}</span><small>{item.description}</small></span> : item.label}{item.hint && <small className="xm-menu-hint">{item.hint}</small>}</button>)}</div>}</span>;
}
export function Popover({ anchor, title, children, onClose, testId, label }: BaseProps & { anchor: ReactNode; title?: ReactNode; children?: ReactNode; onClose?: () => void; label?: string }) {
  const [open, setOpen] = useState(false); const id = useId(); const t = useUiText();
  const close = (restore = true) => { setOpen(false); onClose?.(); if (restore) float.restore(); };
  const float = useFloating(open, () => close(false));
  const frozen = useRef<ReactNode>(null);
  const body = <>{title && <header><strong>{title}</strong><button type="button" className="xm-icon-btn" aria-label={t('close')} onClick={() => close()}><X size={16} aria-hidden="true" /></button></header>}{children}</>;
  if (open) frozen.current = body;
  else if (!float.mounted) frozen.current = null;
  useEffect(() => { if (open && float.position.visibility === 'visible' && float.panel.current) (focusable(float.panel.current)[0] ?? float.panel.current).focus(); }, [open, float.position.visibility]);
  return <span className="xm-popover" ref={float.anchor} data-testid={testId}><Trigger anchor={anchor} open={open} id={id} kind="dialog" label={label ?? t('popover')} toggle={() => { if (open) close(); else setOpen(true); }} />{float.mounted && <div id={id} tabIndex={-1} ref={float.panel} className="xm-popover-panel" data-side={float.side} data-align={float.align} data-exiting={float.exiting ? 'true' : undefined} aria-hidden={float.exiting ? 'true' : undefined} style={float.position} role={float.exiting ? undefined : 'dialog'} aria-label={typeof title === 'string' ? title : label ?? t('popover')} onKeyDown={event => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === 'Tab') {
      const items = focusable(event.currentTarget);
      if (!items.length || document.activeElement === (event.shiftKey ? items[0] : items[items.length - 1])) close(false);
    }
  }}>{float.exiting ? frozen.current : body}</div>}</span>;
}
// icon：名字前面的小图标（模型菜单里各家的标）。title：鼠标停上去看到的字，缺省用 hint。
export type ChoiceOption = { value: string; label: string; hint?: string; icon?: ReactNode; title?: string; disabled?: boolean };
export type ChoiceSection = { label: string; value: string; options: ChoiceOption[]; onChange: (value: string) => void; keepOpen?: boolean; empty?: ReactNode; testId?: string };
export type ChoiceAction = { label: string; icon?: Icon; loading?: boolean; disabled?: boolean; keepOpen?: boolean; testId?: string; onSelect: () => void };
// Radio choices under headings, with plain actions at the bottom. A keepOpen section leaves the menu open
// after a pick: choosing a group changes the models listed under it, and picking one of those should not
// mean opening the menu again. A hint (a group's own description) is hidden from the item's name and read
// as its description instead, so the name stays the bare choice.
export function ChoiceMenu({ anchor, label, sections, actions = [], onOpen, align = 'end', testId }: BaseProps & { anchor: ReactNode; label: string; sections: ChoiceSection[]; actions?: ChoiceAction[]; onOpen?: () => void; align?: 'start' | 'end' }) {
  const [open, setOpen] = useState(false); const id = useId();
  const float = useFloating(open, () => setOpen(false), align); const search = useRef({ text: '', at: 0 });
  const close = (restore = true) => { setOpen(false); if (restore) float.restore(); };
  useEffect(() => {
    if (!open || float.position.visibility !== 'visible' || !float.panel.current) return;
    (float.panel.current.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ?? focusable(float.panel.current)[0])?.focus();
  }, [open, float.position.visibility]);
  const pick = (section: ChoiceSection, value: string) => { if (!section.keepOpen) close(); section.onChange(value); };
  const run = (action: ChoiceAction) => {
    // 保持打开的操作进入忙碌状态时仍须接收方向键和 Esc。原生 disabled 会把焦点丢到 body。
    if (action.disabled || action.loading) return;
    if (!action.keepOpen) close();
    action.onSelect();
  };
  return <span className="xm-menu" data-testid={testId} ref={float.anchor}><Trigger anchor={anchor} open={open} id={id} kind="menu" label={label} toggle={() => { if (!open) onOpen?.(); setOpen(value => !value); }} />{float.mounted && <div id={id} ref={float.panel} className="xm-menu-pop xm-choice-menu" data-side={float.side} data-align={float.align} data-exiting={float.exiting ? 'true' : undefined} aria-hidden={float.exiting ? 'true' : undefined} style={float.position} role={float.exiting ? undefined : 'menu'} aria-label={label} onKeyDown={event => menuKeys(event, close, search.current)}>
    {sections.map((section, index) => <div key={index} role="group" aria-label={section.label} data-testid={section.testId}>
      {index > 0 && <hr role="separator" />}
      <div className="xm-menu-heading" aria-hidden="true">{section.label}</div>
      {section.options.length ? section.options.map((option, place) => {
        const checked = option.value === section.value; const hintId = id + '-' + index + '-' + place;
        return <button key={option.value} type="button" role="menuitemradio" aria-checked={checked} aria-describedby={option.hint ? hintId : undefined} disabled={option.disabled} title={option.title ?? option.hint} onClick={() => pick(section, option.value)}>
          {checked ? <Check size={15} aria-hidden="true" /> : <span className="xm-menu-check" aria-hidden="true" />}
          {option.icon && <span className="xm-menu-icon" aria-hidden="true">{option.icon}</span>}
          <span className="xm-menu-choice"><span>{option.label}</span>{option.hint && <small id={hintId} aria-hidden="true">{option.hint}</small>}</span>
        </button>;
      }) : section.empty && <p className="xm-menu-empty">{section.empty}</p>}
    </div>)}
    {actions.length > 0 && <hr role="separator" />}
    {actions.map((action, index) => <button key={index} type="button" role="menuitem" disabled={action.disabled || (action.loading && !action.keepOpen)} aria-disabled={(action.loading && action.keepOpen) || undefined} aria-busy={action.loading || undefined} data-testid={action.testId} onClick={() => run(action)}>{action.loading ? <RefreshCw className="xm-spin" size={16} aria-hidden="true" /> : action.icon && <action.icon size={16} aria-hidden="true" />}{action.label}</button>)}
  </div>}</span>;
}
// 按字母跳到哪一项按名字比：图标里的 <title>（OpenAI、Gemini）也算在 textContent 里，不能让它排在名字前面。
function menuItemText(item: HTMLElement) { return ((item.querySelector('.xm-menu-choice > span') ?? item).textContent ?? '').trim().toLocaleLowerCase(); }
function menuKeys(event: KeyboardEvent<HTMLDivElement>, close: () => void, search: { text: string; at: number }) {
  if (event.nativeEvent.isComposing) return;
  const options = focusable(event.currentTarget); const current = options.indexOf(document.activeElement as HTMLElement);
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  else if (event.key === 'Tab') { close(); }
  else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault(); event.stopPropagation(); const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length; options[index]?.focus();
  } else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault(); const now = Date.now(); search.text = now - search.at > 600 ? event.key : search.text + event.key; search.at = now;
    const candidate = options.find(item => menuItemText(item).startsWith(search.text.toLocaleLowerCase())); candidate?.focus();
  }
}
