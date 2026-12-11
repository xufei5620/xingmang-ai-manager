import { createContext, useContext, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { AnimatePresence, LazyMotion, MotionConfig, m, type Transition } from 'motion/react';
import NumberFlow, { type Format as NumberFlowFormat } from '@number-flow/react';
import { cx } from './shared';

export { AnimatePresence, m, useIsPresent } from 'motion/react';
export type { HTMLMotionProps, Transition, Variants } from 'motion/react';
export type { NumberFlowFormat };

const MotionRootContext = createContext(false);

export function useInsideMotionRoot(): boolean {
  return useContext(MotionRootContext);
}

const REDUCED_MOTION_ATTRIBUTES = [
  'data-reduced-motion',
  'data-system-reduced-motion',
  'data-reduce-motion',
];

const ANIMATED_MONEY_WRAPPER_STYLE: CSSProperties = {
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'baseline',
};

const SR_ONLY_STYLE: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
  border: 0,
  pointerEvents: 'none',
  userSelect: 'none',
};

const formatterCache = new Map<string, Intl.NumberFormat>();

function loadMotionFeatures() {
  return import('./motion-features').then(mod => mod.motionFeatures);
}

export type MotionSpringKind = 'glide' | 'sidebar' | 'toast';

const BASE_SPRINGS: Record<string, Record<MotionSpringKind, { stiffness: number; damping: number; mass: number }>> = {
  apple: {
    glide: { stiffness: 520, damping: 39, mass: 0.78 },
    sidebar: { stiffness: 500, damping: 38, mass: 0.78 },
    toast: { stiffness: 460, damping: 34, mass: 0.8 },
  },
  spring: {
    glide: { stiffness: 420, damping: 23, mass: 0.82 },
    sidebar: { stiffness: 400, damping: 22, mass: 0.84 },
    toast: { stiffness: 420, damping: 24, mass: 0.82 },
  },
  crisp: {
    glide: { stiffness: 740, damping: 50, mass: 0.68 },
    sidebar: { stiffness: 700, damping: 48, mass: 0.7 },
    toast: { stiffness: 660, damping: 46, mass: 0.72 },
  },
};

export function readMotionTimeScale(): number {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return 1;
  const raw = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--motion-scale'));
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

export function resolveMotionSpring(kind: MotionSpringKind = 'glide'): Transition {
  if (isDocumentReducedMotion()) return { duration: 0 };
  const feel = typeof document !== 'undefined'
    ? document.documentElement.getAttribute('data-motion-feel') ?? 'apple'
    : 'apple';
  const preset = (BASE_SPRINGS[feel] ?? BASE_SPRINGS.apple)[kind];
  const scale = readMotionTimeScale();
  // Time-scaling a damped harmonic oscillator by factor s preserves overshoot
  // geometry exactly when stiffness divides by s^2 and damping divides by s.
  return {
    type: 'spring',
    stiffness: preset.stiffness / (scale * scale),
    damping: preset.damping / scale,
    mass: preset.mass,
  };
}

function getNumberFormatter(locales: Intl.LocalesArgument, format: NumberFlowFormat): Intl.NumberFormat {
  const key = `${JSON.stringify(locales)}:${JSON.stringify(format)}`;
  const cached = formatterCache.get(key);
  if (cached) return cached;
  if (formatterCache.size >= 64) formatterCache.clear();
  const created = new Intl.NumberFormat(locales, format);
  formatterCache.set(key, created);
  return created;
}

function resolveMoneyFormat(decimals?: number, format?: NumberFlowFormat): NumberFlowFormat {
  if (decimals !== undefined) {
    return {
      ...format,
      minimumFractionDigits: format?.minimumFractionDigits ?? decimals,
      maximumFractionDigits: format?.maximumFractionDigits ?? decimals,
    };
  }
  if (format) return format;
  return {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  };
}

export function isDocumentReducedMotion(): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  if (
    root.getAttribute('data-reduced-motion') === 'true'
    || root.getAttribute('data-system-reduced-motion') === 'true'
    || root.getAttribute('data-reduce-motion') === '1'
  ) {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

function usePrefersReducedMotionFlag(): boolean {
  const [reduced, setReduced] = useState<boolean>(isDocumentReducedMotion);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    function sync() {
      setReduced(isDocumentReducedMotion());
    }
    sync();

    const observer = typeof MutationObserver === 'function'
      ? new MutationObserver(sync)
      : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: REDUCED_MOTION_ATTRIBUTES,
    });

    const mediaQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    mediaQuery?.addEventListener('change', sync);

    return () => {
      observer?.disconnect();
      mediaQuery?.removeEventListener('change', sync);
    };
  }, []);

  return reduced;
}

export interface MotionRootProps {
  children: ReactNode;
  reducedMotion?: 'user' | 'always' | 'never';
}

export function MotionRoot({ children, reducedMotion = 'user' }: MotionRootProps) {
  const domReducedMotion = usePrefersReducedMotionFlag();
  const effectiveReducedMotion = reducedMotion === 'user' && domReducedMotion
    ? 'always'
    : reducedMotion;

  return (
    <MotionRootContext.Provider value={true}>
      <LazyMotion features={loadMotionFeatures} strict>
        <MotionConfig reducedMotion={effectiveReducedMotion}>
          {children}
        </MotionConfig>
      </LazyMotion>
    </MotionRootContext.Provider>
  );
}

export interface AnimatedMoneyProps {
  value: number;
  prefix?: string;
  suffix?: string;
  decimals?: number;
  format?: NumberFlowFormat;
  locales?: Intl.LocalesArgument;
  className?: string;
  style?: CSSProperties;
  'data-testid'?: string;
  testId?: string;
}

export interface ResolvedMoneyDisplay {
  finite: boolean;
  value: number;
  prefix: string | undefined;
  suffix: string | undefined;
  locales: Intl.LocalesArgument;
  format: NumberFlowFormat;
  text: string;
}

export function resolveMoneyDisplay(
  value: number,
  options: Pick<AnimatedMoneyProps, 'prefix' | 'suffix' | 'decimals' | 'format' | 'locales'> = {},
): ResolvedMoneyDisplay {
  const locales = options.locales ?? 'en-US';
  const format = resolveMoneyFormat(options.decimals, options.format);
  const { prefix, suffix } = options;

  if (!Number.isFinite(value)) {
    return {
      finite: false,
      value: 0,
      prefix,
      suffix,
      locales,
      format,
      text: '—',
    };
  }

  const formatter = getNumberFormatter(locales, format);
  const absFormatted = formatter.format(Math.abs(value));
  const isRoundedZero = !/[1-9]/.test(absFormatted);

  if (value < 0 && isRoundedZero) {
    const zeroFormatted = formatter.format(0);
    return {
      finite: true,
      value: 0,
      prefix,
      suffix,
      locales,
      format,
      text: `${prefix ?? ''}${zeroFormatted}${suffix ?? ''}`,
    };
  }

  if (value < 0 && prefix && format.style !== 'currency' && !prefix.startsWith('-') && !prefix.startsWith('+')) {
    const negativePrefix = `-${prefix}`;
    return {
      finite: true,
      value: Math.abs(value),
      prefix: negativePrefix,
      suffix,
      locales,
      format,
      text: `${negativePrefix}${absFormatted}${suffix ?? ''}`,
    };
  }

  const formatted = formatter.format(value);
  return {
    finite: true,
    value,
    prefix,
    suffix,
    locales,
    format,
    text: `${prefix ?? ''}${formatted}${suffix ?? ''}`,
  };
}

interface MoneyTransition {
  phase: 'start' | 'animating';
  from: ResolvedMoneyDisplay;
  to: ResolvedMoneyDisplay;
}

export function AnimatedMoney({
  value,
  prefix,
  suffix,
  decimals,
  format,
  locales,
  className,
  style,
  'data-testid': dataTestId,
  testId,
}: AnimatedMoneyProps) {
  const [mounted, setMounted] = useState(false);
  const reducedMotion = usePrefersReducedMotionFlag();

  useEffect(() => {
    setMounted(true);
  }, []);

  const display = useMemo(
    () => resolveMoneyDisplay(value, { prefix, suffix, decimals, format, locales }),
    [value, prefix, suffix, decimals, format, locales],
  );

  const [previousDisplay, setPreviousDisplay] = useState<ResolvedMoneyDisplay>(display);
  const [transition, setTransition] = useState<MoneyTransition | null>(null);

  if (previousDisplay.text !== display.text) {
    const from = transition ? transition.to : previousDisplay;
    setPreviousDisplay(display);
    if (mounted && !reducedMotion && from.finite && display.finite) {
      setTransition({
        phase: transition ? 'animating' : 'start',
        from,
        to: display,
      });
    } else if (transition) {
      setTransition(null);
    }
  }

  useEffect(() => {
    if (reducedMotion && transition) {
      setTransition(null);
    }
  }, [reducedMotion, transition]);

  useEffect(() => {
    if (!transition || transition.phase !== 'start' || typeof requestAnimationFrame !== 'function') return undefined;
    const frame = requestAnimationFrame(() => {
      setTransition((current) => (current?.phase === 'start' ? { ...current, phase: 'animating' } : current));
    });
    return () => cancelAnimationFrame(frame);
  }, [transition]);

  useEffect(() => {
    if (!transition || transition.phase !== 'animating' || typeof window === 'undefined') return undefined;
    const fallbackMs = Math.max(900, Math.round(1300 * readMotionTimeScale()));
    const timer = window.setTimeout(() => {
      setTransition((current) => (current?.to.text === transition.to.text ? null : current));
    }, fallbackMs);
    return () => window.clearTimeout(timer);
  }, [transition]);

  const resolvedTestId = dataTestId ?? testId;
  const mergedClassName = cx('xm-tabular-nums', className);

  if (!mounted || reducedMotion || !display.finite || !transition) {
    return (
      <span className={mergedClassName} style={style} data-testid={resolvedTestId}>
        {display.text}
      </span>
    );
  }

  const active = transition.phase === 'start' ? transition.from : transition.to;
  const targetText = transition.to.text;

  return (
    <span
      className={mergedClassName}
      style={style ? { ...ANIMATED_MONEY_WRAPPER_STYLE, ...style } : ANIMATED_MONEY_WRAPPER_STYLE}
      data-testid={resolvedTestId}
    >
      <NumberFlow
        value={active.value}
        locales={active.locales}
        format={active.format}
        prefix={active.prefix}
        suffix={active.suffix}
        aria-hidden="true"
        respectMotionPreference
        onAnimationsFinish={() => {
          setTransition((current) => (current?.phase === 'animating' && current.to.text === targetText ? null : current));
        }}
      />
      <span style={SR_ONLY_STYLE}>{display.text}</span>
    </span>
  );
}
