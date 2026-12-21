//! The displayed payable amount always comes from a quote. The USD gift
//! is part of the credit and must not be added again to the projected balance.
use super::super::view::AccountTheme;
use super::view::{Surface, method_label};
use super::*;

pub(super) fn credited(value: f64) -> String {
    if !value.is_finite() || value < 0. {
        "—".into()
    } else if value.fract() == 0. {
        format!("${value:.0}")
    } else {
        format!("${value:.2}")
    }
}

pub(super) fn payable(value: f64) -> String {
    if value.is_finite() && value > 0. {
        format!("¥{value:.2}")
    } else {
        "—".into()
    }
}

fn micros(value: f64) -> Option<i64> {
    let scaled = (value * 1_000_000.).round();
    (scaled >= i64::MIN as f64 && scaled < i64::MAX as f64).then_some(scaled as i64)
}

fn line(s: AccountTheme, label: &'static str, value: String, tone: u32) -> Div {
    row()
        .w_full()
        .flex_wrap()
        .gap(px(8.))
        .text_size(px(13.))
        .child(s.note(label).text_color(rgb(s.detail)))
        .child(gap())
        .child(
            div()
                .min_w_0()
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(tone))
                .child(value),
        )
}

fn details(s: AccountTheme, offer: Offer, quote: Option<&Quote>, method: &Method) -> Div {
    let payment = quote.map_or_else(|| "—".into(), |q| payable(q.payable_cny()));
    stack()
        .w_full()
        .gap(px(9.))
        .child(line(s, "支付方式", method_label(method), s.text))
        .child(line(s, "预计到账", credited(offer.credited_usd), s.number))
        .when_some(offer.gift, |d, gift| {
            d.child(line(
                s,
                "其中赠送",
                format!("{}（+{}%）", credited(gift.usd), gift.percent),
                s.ok,
            ))
        })
        .child(s.divider())
        .child(
            row()
                .flex_wrap()
                .gap(px(8.))
                .child(s.title("应付金额"))
                .child(gap())
                .child(
                    div()
                        .text_size(px(if payment.len() > 14 { 17. } else { 23. }))
                        .line_height(px(30.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(s.number))
                        .child(payment),
                ),
        )
}

impl Surface<'_, '_> {
    fn balance(&self) -> Option<i64> {
        let account = &self.desk.account;
        if let Some(balance) = account.home_overview().and_then(|r| r.wallet_micro_usd) {
            return Some(balance);
        }
        match account.profile()?.balance {
            Balance::Xingmang { .. } => None,
            Balance::Legacy { amount } => micros(amount),
        }
    }

    pub(super) fn summary(&self, info: &Info, method: &Method) -> Div {
        let s = self.style;
        let state = self.state;
        let selected = state.selection(self.cx);
        let estimate = selected.as_ref().and_then(|key| state.estimate(key));
        let (status, tone) = match estimate {
            _ if state.checking() => ("正在复核", s.info),
            _ if selected.is_none() => ("待选择", s.muted),
            Some(Some(_)) => ("已报价", s.ok),
            Some(None) => ("报价失败", s.bad),
            None => ("询价中", s.info),
        };
        let mut card = s
            .amount_card()
            .p(px(if self.compact { 14. } else { 18. }))
            .gap(px(12.))
            .child(
                row()
                    .w_full()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(glyph(I::Coins, 16.).text_color(rgb(s.accent)))
                    .child(s.title("充值摘要"))
                    .child(gap())
                    .child(badge(status, tone)),
            );
        let Some(selected) = selected else {
            return card.child(s.note("请选择可用档位或输入符合渠道要求的整数金额。"));
        };
        let quote = estimate.and_then(Option::as_ref);
        let offer = quote.map_or_else(|| info.offer(selected.amount), |q| *q.offer());
        if let Some(balance) = self.balance() {
            card = card
                .child(line(s, "当前余额", wallet(Some(balance)), s.text))
                .when_some(
                    micros(offer.credited_usd).and_then(|delta| balance.checked_add(delta)),
                    |d, after| d.child(line(s, "预计充值后余额", wallet(Some(after)), s.number)),
                )
                .child(s.divider());
        }
        card = card.child(details(s, offer, quote, method));
        if matches!(estimate, Some(None)) {
            card = card
                .child(self.notice(s.warn, "暂时无法获取实付金额，请重新询价。"))
                .child(s.button(
                    self.action(
                        "wallet-quote-refresh",
                        Action::RetryQuote,
                        !state.checking(),
                    ),
                    I::RefreshCw,
                    "重新询价",
                    false,
                ));
        }
        if self.practice {
            card = card
                .child(s.button(
                    self.action("wallet-quote-submit", Action::Review, !state.checking()),
                    I::ShieldCheck,
                    "核对最新报价",
                    true,
                ))
                .child(s.note("核对后还需确认，才会生成示例订单。"));
        }
        card
    }

    pub(super) fn review(&self, approval: &Approval) -> Div {
        let s = self.style;
        let quote = approval.review.quote();
        let mut card = s
            .amount_card()
            .w_full()
            .max_w(px(540.))
            .p(px(18.))
            .gap(px(14.))
            .child(
                row()
                    .gap(px(8.))
                    .child(glyph(I::ShieldCheck, 17.).text_color(rgb(s.accent)))
                    .child(s.title("确认示例订单")),
            )
            .when_some(approval.review.reason(), |d, reason| {
                d.child(self.notice(s.warn, reason.replace("后再支付", "后再确认")))
            });
        let expired = self.state.stale();
        let current = self.state.selection(self.cx).as_ref() == Some(&approval.selection)
            && self
                .state
                .current_method()
                .is_some_and(|m| m.id == quote.method())
            && quote.offer().amount == approval.selection.amount;
        if expired {
            card = card.child(self.notice(s.warn, "报价已过期，请取消后重新核对。"));
        } else if current && let Some(method) = self.state.current_method() {
            card = card.child(details(s, *quote.offer(), Some(quote), method));
        } else {
            card = card.child(self.notice(s.warn, "金额或支付方式已变更，请取消后重新核对。"));
        }
        card.child(s.note("确认后只会新增一笔待支付的示例订单，不会扣款。"))
            .child(
                row()
                    .w_full()
                    .justify_end()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(s.button(
                        self.action("wallet-review-cancel", Action::Cancel, true),
                        I::X,
                        "取消",
                        false,
                    ))
                    .child(s.button(
                        self.action(
                            "wallet-review-confirm",
                            Action::Confirm(self.desk.account.generation, self.state.attempt),
                            self.practice && current && !expired,
                        ),
                        I::Check,
                        "确认模拟订单",
                        true,
                    )),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn amounts_keep_units_and_unavailable_quotes_distinct() {
        assert_eq!(credited(50.), "$50");
        assert_eq!(credited(7.5), "$7.50");
        assert_eq!(payable(45.), "¥45.00");
        assert_eq!(payable(10.2), "¥10.20");
        for invalid in [0., -1., f64::INFINITY, f64::NAN] {
            assert_eq!(payable(invalid), "—");
        }
        assert_eq!(credited(f64::NAN), "—");
    }

    #[test]
    fn projections_use_checked_micro_dollars() {
        assert_eq!(micros(1.125), Some(1_125_000));
        assert_eq!(micros(-0.25), Some(-250_000));
        assert_eq!(micros(1e20), None);
        assert_eq!(micros(f64::NAN), None);
    }
}
