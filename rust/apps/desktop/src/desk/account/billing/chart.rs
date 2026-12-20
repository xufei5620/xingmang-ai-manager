use super::super::view::AccountTheme;
use super::*;
use xingmang_billing_core::{
    projection::{BillingPreference, RunwayHint},
    usage::{UsageReport, usage_cost_text},
};

pub(super) fn metrics(
    data: [(&'static str, String, I); 4],
    width: f32,
    style: AccountTheme,
) -> Div {
    let compact = width < 810.;
    let inset = if compact { 12. } else { 17. };
    let gap = if compact { 10. } else { 14. };
    let available = (width - 3. * gap) / 4. - inset * 2.;
    row()
        .w_full()
        .gap(px(gap))
        .children(
            data.into_iter()
                .enumerate()
                .map(|(i, (label, value, icon))| {
                    let main = i == 0;
                    let header = row()
                        .gap(px(4.))
                        .child(style.note(label).flex_1().min_w_0().truncate())
                        .child(
                            row()
                                .size(px(24.))
                                .rounded(px(8.))
                                .justify_center()
                                .bg(rgb(if main { style.soft } else { style.well }))
                                .child(glyph(icon, 14.).text_color(rgb(if main {
                                    style.accent
                                } else {
                                    style.muted
                                }))),
                        );
                    let size = (available / (value.len().max(1) as f32 * 0.6))
                        .clamp(13., if compact { 21. } else { 26. });
                    let card = if main {
                        style.amount_card()
                    } else {
                        panel(style)
                    };
                    card.id(("usage-metric", i))
                        .flex_1()
                        .h(px(100.))
                        .px(px(inset))
                        .py(px(12.))
                        .justify_between()
                        .hover(|d| d.border_color(rgb(style.track)))
                        .tooltip({
                            let copy = format!("{label}  {value}");
                            move |w, c| Tooltip::new(copy.clone()).build(w, c)
                        })
                        .child(header)
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(size))
                                .line_height(px(31.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(if main { style.number } else { style.text }))
                                .child(value),
                        )
                        .child(
                            div()
                                .rounded_full()
                                .h(px(2.))
                                .w(px(if main { 46. } else { 34. }))
                                .bg(rgb(style.track))
                                .when(main, |d| {
                                    d.bg(linear_gradient(
                                        90.,
                                        linear_color_stop(rgb(style.gold), 0.),
                                        linear_color_stop(rgb(style.soft), 1.),
                                    ))
                                }),
                        )
                }),
        )
}

fn bars(report: &UsageReport, style: AccountTheme) -> Div {
    let mut header = row()
        .gap(px(8.))
        .child(style.title("花费趋势"))
        .child(gap());
    if let Some(daily) = report.daily_average_text() {
        header = header.child(style.note(daily));
    }
    let root = panel(style).p(px(18.)).gap(px(12.)).child(header);
    let Some(scale) = &report.scale else {
        return root.child(style.note("额度换算单位暂不可用，未计算消费金额。"));
    };
    if scale.top_cents == 0 || report.bars.is_empty() {
        return root.child(style.note("该时间段暂无用量").py(px(72.)).text_center());
    }
    // Both axis labels and bar heights use the billing report's integer scale.
    let ticks = scale.tick_labels();
    let axis = ticks
        .iter()
        .map(String::len)
        .max()
        .unwrap_or(0)
        .clamp(6, 13) as f32
        * 7.
        + 10.;
    let mut plot = div().relative().h(px(192.)).w_full();
    for (tick, label) in scale.ticks_cents.iter().zip(ticks) {
        let bottom = 24. + *tick as f32 / scale.top_cents as f32 * 140.;
        plot = plot.child(
            row()
                .absolute()
                .left_0()
                .right_0()
                .bottom(px(bottom - 9.))
                .child(
                    style
                        .note(label)
                        .w(px(axis - 8.))
                        .text_size(px(11.5))
                        .text_right()
                        .truncate(),
                )
                .child(style.divider().ml(px(8.)).flex_1()),
        );
    }
    let mut chart = row()
        .absolute()
        .left(px(axis))
        .right_0()
        .bottom_0()
        .items_end()
        .gap(px(5.));
    for (index, b) in report.bars.iter().enumerate() {
        let fraction = b.cost.map_or(0., |amount| scale.fraction(amount)) as f32;
        let height = if b.totals.quota > 0 {
            (fraction * 140.).clamp(3., 140.)
        } else {
            0.
        };
        let current = index + 1 == report.bars.len();
        let label = usage_cost_text(b.cost);
        let info = format!(
            "{}    {}    {} 次    {} Token",
            b.segment.title,
            label,
            digits(b.totals.requests),
            digits(b.totals.tokens),
        );
        let bar = div()
            .rounded_t(px(6.))
            .rounded_b(px(2.))
            .w(relative(0.7))
            .max_w(px(34.))
            .h(px(height))
            .bg(rgb(style.track))
            .when(current, |d| {
                d.bg(linear_gradient(
                    90.,
                    linear_color_stop(rgb(style.pick(0xd2a453, 0xc9a05a)), 0.),
                    linear_color_stop(rgb(style.gold), 1.),
                ))
            });
        let col = stack()
            .id(("usage-column", index))
            .flex_1()
            .min_w_0()
            .items_center()
            .gap(px(6.))
            .aria_label(info.clone())
            .tooltip(move |w, cx| Tooltip::new(info.clone()).build(w, cx))
            .child(
                stack()
                    .w_full()
                    .h(px(168.))
                    .items_center()
                    .justify_end()
                    .gap(px(5.))
                    .when(current, |d| {
                        d.child(
                            style
                                .note(label)
                                .text_color(rgb(style.accent))
                                .text_size(px(11.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .truncate(),
                        )
                    })
                    .child(bar),
            )
            .child(
                style
                    .note(b.segment.label.clone())
                    .truncate()
                    .when(current, |d| {
                        d.text_color(rgb(style.accent))
                            .font_weight(FontWeight::SEMIBOLD)
                    }),
            );
        chart = chart.child(col);
    }
    root.child(plot.child(chart))
}

fn models(report: &UsageReport, style: AccountTheme) -> Div {
    let mut tile = panel(style).min_w_0().p(px(18.)).gap(px(13.)).child(
        row()
            .gap(px(8.))
            .child(style.title("按模型"))
            .child(gap())
            .child(style.note("前五名")),
    );
    if report.top_models.is_empty() {
        return tile.child(style.note("此时段没有模型用量。"));
    }
    for (index, m) in report.top_models.iter().enumerate() {
        let tint = style.gold;
        let name = m.model.clone();
        let hint = m.title();
        tile = tile.child(
            stack()
                .id(("usage-model", index))
                .gap(px(5.))
                .tooltip(move |w, cx| Tooltip::new(hint.clone()).build(w, cx))
                .child(
                    row()
                        .gap(px(9.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(13.))
                                .truncate()
                                .child(name),
                        )
                        .child(
                            style
                                .note(usage_cost_text(m.cost))
                                .text_color(rgb(style.text)),
                        )
                        .child(
                            style
                                .note(format!("{}%", m.percent))
                                .w(px(38.))
                                .text_right(),
                        ),
                )
                .child(
                    div().rounded(px(2.)).h(px(3.)).bg(rgb(style.track)).child(
                        div()
                            .h_full()
                            .rounded(px(2.))
                            .bg(rgb(tint))
                            .w(relative(m.percent as f32 / 100.)),
                    ),
                ),
        );
    }
    tile
}

fn subscription(view: &Overview, style: AccountTheme) -> Div {
    let mut line = row()
        .gap(px(10.))
        .child(glyph(I::CalendarDays, 18.).text_color(rgb(style.info)));
    let mut footer = None;
    if let Some(plan) = &view.plan {
        let name = plan.name.as_deref().unwrap_or("有效订阅");
        line = line
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(px(15.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(name.to_owned()),
            )
            .child(style.note(format!("至 {}", plan.ends_at)).flex_shrink_0())
            .when(plan.short, |d| {
                d.child(badge("请留意余量与到期日", style.warn))
            });
        if let (Some(used), Some(total)) = (plan.used_micro_usd, plan.total_micro_usd)
            && total > 0
        {
            footer = Some(format!(
                "已用 {}  /  {}",
                wallet(Some(used)),
                wallet(Some(total))
            ));
        }
    } else {
        line = line.child(style.note(if view.subscription_known {
            "暂无有效订阅"
        } else {
            "尚未读到订阅状态"
        }))
    }
    if let Some(preference) = view.preference {
        line = line.child(gap()).child(badge(
            match preference {
                BillingPreference::SubscriptionOnly => "仅用订阅",
                BillingPreference::SubscriptionFirst => "优先订阅",
                BillingPreference::WalletOnly => "仅用钱包",
                BillingPreference::WalletFirst => "优先钱包",
            },
            style.info,
        ))
    }
    let mut box_view = panel(style).p(px(17.)).gap(px(12.)).child(line);
    let basis = if view.plan.is_some()
        && matches!(
            view.preference,
            Some(BillingPreference::SubscriptionFirst | BillingPreference::WalletFirst)
        ) {
        "按订阅和钱包合计"
    } else {
        "按近七天用量"
    };
    let hint = view.estimate.and_then(|v| v.hint()).map(|hint| match hint {
        RunwayHint::Empty => "可用额度已用尽".to_owned(),
        RunwayHint::UnderOneDay => format!("{basis}估算，剩余不足一天"),
        RunwayHint::Days(n) => format!("{basis}估算，还可用约 {n} 天"),
        RunwayHint::OverOneYear => format!("{basis}估算，还可用一年以上"),
    });
    if footer.is_some() || hint.is_some() {
        let color = if view.estimate.is_some_and(|v| v.low) {
            style.warn
        } else {
            style.ok
        };
        box_view = box_view.child(
            row()
                .gap(px(16.))
                .when_some(footer, |d, s| d.child(style.note(s)))
                .child(gap())
                .when_some(hint, |d, s| d.child(style.note(s).text_color(rgb(color)))),
        );
    }
    box_view
}

pub(super) fn overview(view: &Overview, width: f32, style: AccountTheme) -> Div {
    let mut root = stack().gap(px(14.));
    let historical = matches!(view.spend, Spend::AllTime { .. });
    let (amount, requests, tokens) = match &view.spend {
        Spend::Trend(report) => (
            usage_cost_text(report.cost),
            report.totals.requests,
            report.totals.tokens,
        ),
        Spend::AllTime {
            cost_usd,
            requests,
            tokens,
        } => (cost(Some(*cost_usd)), *requests, *tokens),
    };
    root = root.child(metrics(
        [
            ("钱包余额", wallet(view.wallet_micro_usd), I::CreditCard),
            (
                if historical {
                    "累计花费"
                } else {
                    "所选时段花费"
                },
                amount,
                I::Coins,
            ),
            ("请求次数", digits(requests), I::Activity),
            ("Token 用量", digits(tokens), I::FileText),
        ],
        width,
        style,
    ));
    if view.skipped > 0 {
        root = root.child(
            style
                .note(format!(
                    "有 {} 条记录未计入，以下结果不完整。",
                    view.skipped
                ))
                .text_color(rgb(style.warn)),
        );
    }
    if let Spend::Trend(report) = &view.spend {
        if width > 910. {
            root = root.child(
                div()
                    .flex()
                    .gap(px(14.))
                    .child(bars(report, style).flex_1())
                    .child(models(report, style).w(px((width * 0.345).min(410.)))),
            );
        } else {
            root = root.child(bars(report, style)).child(models(report, style));
        }
    } else {
        root =
            root.child(style.note("历史站提供全部时间的累计数据。按日期查询请打开「调用明细」。"));
    }
    root.child(subscription(view, style))
}
