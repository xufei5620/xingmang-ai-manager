import { forwardRef, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Archive, ChevronDown, FolderOpen, Info, MoreHorizontal, RefreshCw } from 'lucide-react';
import { toolKindLabels, tools } from '../registry/tools';
import { antigravityTools, clientConnections } from '../registry/clients';
import { statuses } from '../registry/status';
import { BrandIcon, Kbd, type ToolId } from './brand';
import { Menu, type MenuItem, type MenuNote } from './floating';
import { cx, iconSize, useBalanceTier, useUiText, type BaseProps, type Icon, type Size, type Tone } from './shared';

export type ButtonProps = BaseProps & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style' | 'color'> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'accent' | 'balance'; size?: Size; icon?: Icon; iconRight?: Icon; loading?: boolean; kbd?: string;
};
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'secondary', size = 'md', icon: Icon, iconRight: Right, loading, disabled, kbd, children, testId, type = 'button', ...props }, ref) {
  const tier = useBalanceTier();
  return <button {...props} ref={ref} className={cx('xm-btn', 'xm-btn-' + variant, 'xm-btn-' + size, !children && 'xm-btn-icon')} data-balance-tier={variant === 'balance' ? tier : undefined} data-testid={testId} disabled={disabled || loading} aria-busy={loading || undefined} type={type}>
    {loading ? <RefreshCw className="xm-spin" size={iconSize[size]} aria-hidden="true" /> : Icon ? <Icon size={iconSize[size]} aria-hidden="true" /> : null}
    {children && <span>{children}</span>}{Right && <Right size={iconSize[size]} aria-hidden="true" />}{kbd && <Kbd keys={kbd} />}
  </button>;
});
export function Pill({ tone = 'neutral', dot = false, children, testId }: BaseProps & { tone?: Tone; dot?: boolean; children?: ReactNode }) {
  return <span className={'xm-pill xm-tone-' + tone} data-testid={testId}>{dot && <i aria-hidden="true" />}{children}</span>;
}
// 卡片头高度固定，一句长说明跟在标题后面会把标题挤成两行（检查页「Codex 干活检查」）；
// 超过这个字数的说明改放进卡片第一行单独成段，计数、时间这类短说明照旧跟在标题后面。
const cardMetaInlineLimit = 24;
export function Card({ title, meta, actions, collapsible, defaultOpen = true, onOpenChange, padding = 'md', children, testId }: BaseProps & { title?: ReactNode; meta?: ReactNode; actions?: ReactNode; collapsible?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void; padding?: 'none' | 'md'; children?: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen); const bodyId = useId(); const collapseRef = useRef<HTMLDivElement>(null); const t = useUiText();
  const lead = Boolean(title) && typeof meta === 'string' && meta.length > cardMetaInlineLimit;
  useEffect(() => { if (collapseRef.current) collapseRef.current.inert = Boolean(collapsible && !open); }, [collapsible, open]);
  const body = <div id={collapsible ? undefined : bodyId} className="xm-card-body">{lead && <p className="xm-card-lead">{meta}</p>}{children}</div>;
  return <section className={cx('xm-card', 'xm-card-' + padding, collapsible && !open && 'is-collapsed')} data-testid={testId}>{title && <header className="xm-card-head"><div><h2>{title}</h2>{meta && !lead && <small title={typeof meta === 'string' ? meta : undefined}>{meta}</small>}</div><div className="xm-card-actions">{actions}{collapsible && <Button variant="ghost" size="sm" icon={ChevronDown} aria-label={open ? t('collapse') : t('expand')} aria-expanded={open} aria-controls={bodyId} onClick={() => { setOpen(!open); onOpenChange?.(!open); }} />}</div></header>}{collapsible ? <div ref={collapseRef} id={bodyId} className={cx('xm-card-collapse', !open && 'is-collapsed')} aria-hidden={!open || undefined}><div className="xm-card-collapse-inner">{body}</div></div> : body}</section>;
}
// onOpen: the whole row opens something. The title becomes the button (keyboard and screen readers reach
// it there) and stretches over the row; buttons in actions stay on top and keep their own clicks.
export function ListRow({ icon: Icon, leading, title, badge, desc, descMono, meta, actions, off, anchor, onOpen, openTestId, testId }: BaseProps & { icon?: Icon; leading?: ReactNode; title: ReactNode; badge?: ReactNode; desc?: ReactNode; descMono?: boolean; meta?: ReactNode; actions?: ReactNode; off?: boolean; anchor?: string; onOpen?: () => void; openTestId?: string }) {
  return <div className={cx('xm-list-row', off && 'is-off', onOpen && 'is-openable')} data-testid={testId} data-anchor={anchor}>{leading ? <span className="xm-row-icon">{leading}</span> : Icon && <span className="xm-row-icon"><Icon size={18} aria-hidden="true" /></span>}<div className="xm-row-main"><div className="xm-row-title">{onOpen ? <button type="button" className="xm-row-open" onClick={onOpen} data-testid={openTestId}>{title}</button> : title}{badge}</div>{desc && <div className={cx('xm-row-desc', descMono && 'xm-mono')}>{desc}</div>}</div>{meta && <div className="xm-row-meta">{meta}</div>}<div className="xm-row-actions">{actions}</div></div>;
}
export type ToolStatus = keyof typeof statuses.tool;
export function ToolRow({ tool, status, version, route, model, modelHint, detail, extraAction, primaryAction, menu, menuLabel, progress, testId }: BaseProps & { tool: ToolId; status: ToolStatus; version?: string; route?: string; model?: string; modelHint?: string; detail?: string; extraAction?: ReactNode; primaryAction: ReactNode; menu?: Array<MenuItem | 'divider'>; menuLabel?: string; progress?: number }) {
  const definition = tools.find(item => item.id === tool) ?? clientConnections.find(item => item.id === tool); const [text, tone] = statuses.tool[status]; const t = useUiText(); const moreLabel = menuLabel ?? t('more');
  // 线路排在最前：这一栏最宽 200，版本带推荐说明或模型名长时，排在后面的线路会被省略号截掉。
  const subtitle = detail ?? (version ? [route, version.startsWith('v') ? version : 'v' + version, model].filter(Boolean).join(' · ') : definition?.vendor);
  return <div className="xm-tool-row" data-testid={testId}><BrandIcon tool={tool} size={40} variant="tile" /><div className="xm-tool-name"><strong>{definition?.name ?? tool}</strong><small title={modelHint && !detail ? subtitle + '\n' + modelHint : subtitle}>{subtitle}</small></div><div className="xm-tool-status"><Pill tone={tone} dot>{text}{(status === 'installing' || status === 'updating') && typeof progress === 'number' ? ' ' + Math.round(progress) + '%' : ''}</Pill></div><div className="xm-tool-extra">{extraAction}</div><div className="xm-tool-primary">{primaryAction}</div><div className="xm-tool-menu">{menu && <Menu items={menu} label={moreLabel} anchor={<Button size="sm" icon={MoreHorizontal} variant="ghost" aria-label={moreLabel} title={moreLabel} />} />}</div>{typeof progress === 'number' && <div className="xm-tool-progress"><Progress value={progress} /></div>}</div>;
}
// v4 首页的工具卡片：上面图标、名字和「厂商 · 种类」，中间一两行说明，底下左边一块牌子（来源、状态），右边按钮和「…」。
// 底下那一行是弹性排开的：牌子可以缩、超长就省略号，按钮排在它后面，两者永远不叠（批 04 修的就是工具行里这个叠字）。
/** Only offer disclosure for text that actually wraps past the preview.
 * Keeping the text mounted preserves selection and the card's accessible description. */
function ToolCardDetail({ name, meta, tone, title }: { name: string; meta: ReactNode; tone?: 'warn' | 'bad'; title?: string }) {
  const text = useRef<HTMLSpanElement>(null);
  const id = useId();
  const [shown, setShown] = useState<ReactNode>(null);
  const expanded = shown !== null && shown === meta;
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = text.current;
    if (!node || expanded) return;
    const measure = () => {
      if (node.clientWidth) setClipped(node.scrollHeight > node.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded, meta]);
  const t = useUiText();
  return <div className="xm-tool-card-detail" data-expanded={expanded || undefined}>
    <span className={cx('xm-tool-card-text', tone && 'xm-tone-' + tone)} ref={text} id={id} title={title}>{meta}</span>
    {(clipped || expanded) && <button type="button" aria-controls={id} aria-expanded={expanded}
      aria-label={`${t(expanded ? 'collapse' : 'expand')} ${name} 详情`} onClick={() => setShown(expanded ? null : meta)}>
      <ChevronDown size={15} aria-hidden="true" />
    </button>}
  </div>;
}

export function ToolCard({ tool, installed, busy, connection, meta, metaTone, metaTitle, link, badge, actions, menu, menuLabel, progress, off, testId }: BaseProps & { tool: ToolId; installed?: boolean; busy?: boolean; connection?: MenuItem; meta: ReactNode; metaTone?: 'warn' | 'bad'; metaTitle?: string; link?: ReactNode; badge?: ReactNode; actions?: ReactNode; menu?: Array<MenuItem | MenuNote | 'divider'>; menuLabel?: string; progress?: number; off?: boolean }) {
  const definition = tools.find(item => item.id === tool) ?? clientConnections.find(item => item.id === tool) ?? antigravityTools.find(item => item.id === tool); const t = useUiText(); const name = definition?.name ?? tool; const moreLabel = menuLabel ?? (/[\u4e00-\u9fff]$/.test(name) ? name : name + ' ') + t('more');
  return <section className={cx('xm-tool-card', off && 'is-off')} data-testid={testId} data-installed={installed ?? !off} data-tone={metaTone} aria-busy={busy || undefined}>
    <div className="xm-tool-card-head"><BrandIcon tool={tool} size={40} variant="tile" /><div><strong>{name}</strong>{definition && <small>{definition.vendor + ' · ' + toolKindLabels[definition.kind]}</small>}</div>
      {connection && <button type="button" className="xm-tool-card-info" title={connection.label} aria-label={name + ' ' + connection.label}
        aria-haspopup="dialog" data-testid={`tool-${tool}-connection`} onClick={connection.onSelect}><Info size={15} aria-hidden="true" /></button>}
    </div>
    <div className="xm-tool-card-meta"><ToolCardDetail name={name} meta={meta} tone={metaTone} title={metaTitle} />{link}</div>
    <div className="xm-tool-card-foot">{typeof progress === 'number' ? <div className="xm-tool-card-progress"><Progress value={progress} /><span>{Math.round(progress) + '%'}</span></div> : badge && <div className="xm-tool-card-badge">{badge}</div>}<div className="xm-tool-card-actions">{actions}{menu && <Menu items={connection ? [...menu, 'divider', connection] : menu} label={moreLabel} anchor={<Button size="sm" icon={MoreHorizontal} variant="ghost" aria-label={moreLabel} title={moreLabel} />} />}</div></div>
  </section>;
}
export function SessionRow({ tool, title, path, model, count, when, archived, onOpen, testId }: BaseProps & { tool: ToolId; title: string; path: string; model: string; count: number; when: string; archived?: boolean; onOpen: () => void }) {
  const t = useUiText(); const definition = tools.find(item => item.id === tool);
  return <ListRow testId={testId} icon={Archive} title={title} badge={archived && <Pill>{t('archived')}</Pill>} desc={path} descMono meta={<span>{definition?.name ?? tool} · {model} · {count} · {when}</span>} actions={<Button size="sm" icon={FolderOpen} onClick={onOpen}>{t('open')}</Button>} />;
}
/** leading 画在字前面（工具标志），meta 画在字后面（数量、「未安装」）；缺省 = 只有字。 */
// title: a hover line for one choice, used to say why it is greyed out (「当前账号用不了生成视频」).
type Choice = { value: string; label: string; icon?: Icon; disabled?: boolean; title?: string; panelId?: string; leading?: ReactNode; meta?: ReactNode };
function Choices({ options, value, onChange, testId, kind, variant, label, activation = kind === 'tabs' ? 'manual' : 'automatic' }: BaseProps & { options: Choice[]; value: string; onChange: (value: string) => void; kind: 'segment' | 'tabs'; variant?: 'underline' | 'pill'; label?: string; activation?: 'manual' | 'automatic' }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]); const trackRef = useRef<HTMLDivElement>(null); const baseId = useId();
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);
  const [animated, setAnimated] = useState(false);
  const selected = options.findIndex(item => item.value === value && !item.disabled);
  const entry = selected >= 0 ? selected : options.findIndex(item => !item.disabled);
  const activeIndex = options.findIndex(item => item.value === value);
  useLayoutEffect(() => {
    const track = trackRef.current;
    const active = activeIndex >= 0 ? refs.current[activeIndex] : null;
    if (!track || !active) { setIndicator(null); return; }
    let frame = 0;
    const sync = () => {
      if (!active.offsetWidth) return;
      const nextLeft = active.offsetLeft; const nextWidth = active.offsetWidth;
      setIndicator(current => current && current.left === nextLeft && current.width === nextWidth ? current : { left: nextLeft, width: nextWidth });
      if (!animated) frame = window.requestAnimationFrame(() => setAnimated(true));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return () => { if (frame) window.cancelAnimationFrame(frame); };
    const observer = new ResizeObserver(sync);
    observer.observe(track); observer.observe(active);
    return () => { if (frame) window.cancelAnimationFrame(frame); observer.disconnect(); };
  }, [activeIndex, options.length, variant, animated]);
  const gliding = indicator !== null;
  const indicatorNode = <span className="xm-choice-indicator" aria-hidden="true" style={indicator ? { transform: `translate3d(${indicator.left}px, 0, 0)`, width: indicator.width } : undefined} />;
  return <div ref={trackRef} className={cx('xm-' + kind, kind === 'tabs' && variant === 'pill' && 'xm-tabs-pill')} data-gliding={gliding ? 'true' : undefined} data-glide-animated={animated ? 'true' : undefined} role={kind === 'tabs' ? 'tablist' : 'group'} aria-label={label} data-testid={testId}>{indicatorNode}{options.map(({ value: itemValue, label: itemLabel, icon: Icon, disabled, title, panelId, leading, meta }, index) => <button id={baseId + '-' + index} className={itemValue === value ? 'is-active' : ''} ref={node => { refs.current[index] = node; }} disabled={disabled} title={title} key={itemValue} tabIndex={index === entry ? 0 : -1} aria-selected={kind === 'tabs' ? itemValue === value : undefined} aria-pressed={kind === 'segment' ? itemValue === value : undefined} aria-controls={panelId} onClick={() => onChange(itemValue)} onKeyDown={event => {
    if (event.nativeEvent.isComposing || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); const enabled = options.map((item, i) => item.disabled ? -1 : i).filter(i => i >= 0); const current = enabled.indexOf(index);
    const next = event.key === 'Home' ? enabled[0] : event.key === 'End' ? enabled[enabled.length - 1] : enabled[(current + (event.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length];
    if (next !== undefined) { refs.current[next]?.focus(); if (activation === 'automatic') onChange(options[next].value); }
  }} role={kind === 'tabs' ? 'tab' : undefined} type="button">{Icon && <Icon size={15} aria-hidden="true" />}{leading}{itemLabel}{meta}</button>)}</div>;
}
// activation 'manual': arrow keys only move focus and Enter/Space picks. For a choice that acts as soon
// as it is picked (Codex's interface language restarts a running Codex), a stray arrow key must not.
export function Segment(props: BaseProps & { options: Choice[]; value: string; onChange: (value: string) => void; label?: string; activation?: 'manual' | 'automatic' }) { return <Choices {...props} kind="segment" />; }
// UI v4.0 filter chips (records by tool, tutorials by category): a row of toggle buttons that each
// carry a count. Unlike Segment they wrap onto a second line instead of squeezing, and a count the
// caller has not read yet is left out rather than drawn as 0.
export type ChipOption = { value: string; label: string; count?: number; leading?: ReactNode; testId?: string };
export function Chips({ options, value, onChange, label, testId }: BaseProps & { options: ChipOption[]; value: string; onChange: (value: string) => void; label?: string }) {
  return <div className="xm-chips" role="group" aria-label={label} data-testid={testId}>{options.map(option => <button type="button" key={option.value} className={cx('xm-chip', Boolean(option.leading) && 'has-leading')} aria-pressed={option.value === value} onClick={() => onChange(option.value)} data-testid={option.testId}>{option.leading && <span className="xm-chip-lead" aria-hidden="true">{option.leading}</span>}{option.label}{typeof option.count === 'number' && <span className="xm-chip-count">{option.count}</span>}</button>)}</div>;
}
export function Tabs({ items, variant, ...props }: BaseProps & { items: Choice[]; value: string; onChange: (value: string) => void; variant?: 'underline' | 'pill'; label?: string; activation?: 'manual' | 'automatic' }) { return <Choices {...props} options={items} kind="tabs" variant={variant} />; }
export function Empty({ icon: Icon, title, description, action, testId }: BaseProps & { icon: Icon; title: ReactNode; description: ReactNode; action?: ReactNode }) {
  return <div className="xm-empty" data-testid={testId}><Icon size={28} aria-hidden="true" /><h3>{title}</h3>{description && <p>{description}</p>}{action && <div className="xm-empty-actions">{action}</div>}</div>;
}
export function Progress({ value, tone = 'accent', label, testId }: BaseProps & { value: number; tone?: Tone; label?: ReactNode }) {
  const safeValue = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0; const labelId = useId(); const t = useUiText();
  return <div className="xm-progress" data-testid={testId}><div className="xm-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={safeValue} aria-labelledby={label ? labelId : undefined} aria-label={label ? undefined : t('progress')}><div className={'xm-progress-bar xm-tone-' + tone} style={{ width: `${safeValue}%` }} /></div>{label && <span id={labelId}>{label}</span>}</div>;
}
export function Skeleton({ rows = 3, testId }: BaseProps & { rows?: number }) {
  const t = useUiText();
  return <div className="xm-skeleton" data-testid={testId} aria-busy="true" aria-label={t('loading')}>{Array.from({ length: Math.max(1, Math.min(50, Math.floor(rows))) }, (_, index) => <i key={index} aria-hidden="true" />)}</div>;
}
export function ShinyText({ children, active = true, as = 'span', className, testId }: BaseProps & { children: ReactNode; active?: boolean; as?: 'span' | 'p' | 'div'; className?: string }) {
  const Tag = as;
  return <Tag className={cx('xm-shiny-text', active && 'is-active', className)} data-testid={testId}>{children}</Tag>;
}
type TableRow = Record<string, ReactNode>;
// rowLabel: what a screen reader announces for a clickable row. Without it the first cell is used when it
// is plain text; a cell that is an element (a relative time, a styled id) would read as "[object Object]",
// so the row key stands in instead.
export function Table({ columns, rows, rowKey, rowLabel, onRowClick, empty, testId, label }: BaseProps & { columns: Array<{ key: string; label: string; align?: 'left' | 'right' }>; rows: TableRow[]; rowKey: (row: TableRow) => string; rowLabel?: (row: TableRow) => string; onRowClick?: (row: TableRow) => void; empty: ReactNode; label?: string }) {
  const accessibleName = (row: TableRow) => { const first = row[columns[0]?.key]; return rowLabel?.(row) ?? (typeof first === 'string' || typeof first === 'number' ? String(first) : rowKey(row)); };
  const isAction = (target: EventTarget | null, row: EventTarget) => target instanceof HTMLElement && target !== row && Boolean(target.closest('button, a, input, select, textarea'));
  return <div className="xm-table-wrap" data-testid={testId}>{rows.length ? <table aria-label={label}><thead><tr>{columns.map(column => <th scope="col" key={column.key} className={column.align === 'right' ? 'is-num' : undefined}>{column.label}</th>)}</tr></thead><tbody>{rows.map(row => <tr key={rowKey(row)} tabIndex={onRowClick ? 0 : undefined} aria-label={onRowClick ? accessibleName(row) : undefined} onClick={event => { if (!isAction(event.target, event.currentTarget)) onRowClick?.(row); }} onKeyDown={event => { if (onRowClick && event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onRowClick(row); } }}>{columns.map(column => <td key={column.key} className={column.align === 'right' ? 'is-num' : undefined}>{row[column.key]}</td>)}</tr>)}</tbody></table> : <Empty icon={Archive} title={empty} description="" />}</div>;
}
export function PageHead({ title, lead, actions, testId }: BaseProps & { title: ReactNode; lead?: ReactNode; actions?: ReactNode }) { return <header className="xm-page-head" data-testid={testId}><div className="xm-page-head-copy"><h1>{title}</h1>{lead && <p>{lead}</p>}</div>{actions && <div className="xm-page-head-actions">{actions}</div>}</header>; }
export function Toolbar({ left, search, right, testId }: BaseProps & { left?: ReactNode; search?: ReactNode; right?: ReactNode }) { return <div className="xm-toolbar" data-testid={testId}>{left && <div className="xm-toolbar-left">{left}</div>}{search && <div className="xm-toolbar-search">{search}</div>}{right && <div className="xm-toolbar-right">{right}</div>}</div>; }
// wide: the control takes the full width under the title (v4 theme cards); badge: a small tag after the title (「重启后生效」).
export function SettingRow({ title, description, control, anchor, badge, wide, testId }: BaseProps & { title: ReactNode; description: ReactNode; control: ReactNode; anchor?: string; badge?: ReactNode; wide?: boolean }) { return <div className={cx('xm-setting-row', wide && 'is-wide')} data-testid={testId} data-anchor={anchor}><div><strong>{title}{badge ? <span className="xm-setting-badge">{badge}</span> : null}</strong>{description ? <p>{description}</p> : null}</div><div>{control}</div></div>; }
