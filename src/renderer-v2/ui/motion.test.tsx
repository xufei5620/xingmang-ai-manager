import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AnimatedMoney, AnimatePresence, MotionRoot, isDocumentReducedMotion, m, resolveMoneyDisplay } from './motion';

describe('renderer-v2 motion adapter (Node SSR without DOM)', () => {
  it('renders MotionRoot, m.div and AnimatePresence without a DOM', () => {
    const html = renderToStaticMarkup(
      <MotionRoot>
        <AnimatePresence mode="wait">
          <m.div
            key="card"
            data-testid="motion-card"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
          >
            星芒动效已就绪
          </m.div>
        </AnimatePresence>
      </MotionRoot>,
    );

    expect(html).toContain('data-testid="motion-card"');
    expect(html).toContain('星芒动效已就绪');
    expect(isDocumentReducedMotion()).toBe(false);
  });

  it('renders AnimatedMoney as a tabular-nums span with formatted value and data-testid during SSR', () => {
    const usd = renderToStaticMarkup(
      <AnimatedMoney
        prefix="$"
        value={23456.78}
        decimals={2}
        className="balance-amount"
        data-testid="wallet-balance"
      />,
    );
    expect(usd).toBe('<span class="xm-tabular-nums balance-amount" data-testid="wallet-balance">$23,456.78</span>');

    const cny = renderToStaticMarkup(
      <AnimatedMoney
        prefix="¥"
        value={199}
        decimals={0}
        testId="recharge-price"
      />,
    );
    expect(cny).toBe('<span class="xm-tabular-nums" data-testid="recharge-price">¥199</span>');
  });

  it('supports custom Intl format options, negative balances, negative zero and non-finite fallback', () => {
    const negative = renderToStaticMarkup(
      <AnimatedMoney prefix="$" value={-0.03} decimals={2} data-testid="balance-negative" />,
    );
    expect(negative).toBe('<span class="xm-tabular-nums" data-testid="balance-negative">-$0.03</span>');

    const negativeZero = renderToStaticMarkup(
      <AnimatedMoney prefix="$" value={-0.001} decimals={2} data-testid="balance-neg-zero" />,
    );
    expect(negativeZero).toBe('<span class="xm-tabular-nums" data-testid="balance-neg-zero">$0.00</span>');

    const currencyFormat = renderToStaticMarkup(
      <AnimatedMoney
        value={88.5}
        format={{ style: 'currency', currency: 'USD', minimumFractionDigits: 2 }}
        data-testid="balance-currency"
      />,
    );
    expect(currencyFormat).toBe('<span class="xm-tabular-nums" data-testid="balance-currency">$88.50</span>');

    const nonFinite = renderToStaticMarkup(
      <AnimatedMoney prefix="$" value={Number.NaN} data-testid="balance-missing" />,
    );
    expect(nonFinite).toBe('<span class="xm-tabular-nums" data-testid="balance-missing">—</span>');

    expect(resolveMoneyDisplay(-0.03, { prefix: '$', decimals: 2 })).toMatchObject({
      finite: true,
      value: 0.03,
      prefix: '-$',
      text: '-$0.03',
    });
  });

  it('detects reduced motion flags on documentElement safely when DOM globals exist', () => {
    const originalDocument = globalThis.document;
    try {
      const attrs = new Map<string, string>();
      const fakeDocument = {
        documentElement: {
          getAttribute: (name: string) => attrs.get(name) ?? null,
        },
      } as unknown as Document;
      Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true, writable: true });

      expect(isDocumentReducedMotion()).toBe(false);

      attrs.set('data-reduced-motion', 'true');
      expect(isDocumentReducedMotion()).toBe(true);

      attrs.clear();
      attrs.set('data-system-reduced-motion', 'true');
      expect(isDocumentReducedMotion()).toBe(true);

      attrs.clear();
      attrs.set('data-reduce-motion', '1');
      expect(isDocumentReducedMotion()).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true });
    }
  });
});
