use super::view_ui::ViewCtx;
use super::*;

pub(super) fn render(ctx: &ViewCtx<'_, '_>) -> Div {
    let data = ctx.data;
    let style = ctx.style;
    let subscriptions = &data.subscriptions;
    let mut header = row()
        .w_full()
        .flex_wrap()
        .gap(px(8.))
        .child(glyph(I::CalendarDays, 17.).text_color(rgb(style.accent)))
        .child(style.title("我的订阅"))
        .when(subscriptions.len() > 1, |d| {
            d.child(badge(format!("共 {} 份", subscriptions.len()), style.info))
        });
    if data.account().realm() == Realm::Xingmang {
        header = header
            .child(gap())
            .child(style.note(format!("示例余额 {}", wallet(data.balance_micro_usd))));
    }
    let mut card = ctx.card().child(header);
    if subscriptions.is_empty() {
        card = card.child(style.note("暂无订阅，可在下方查看套餐。"));
    }
    for (index, sub) in subscriptions.iter().enumerate() {
        if index > 0 {
            card = card.child(style.divider());
        }
        card = card.child(item(sub, ctx));
    }
    let mut root = stack()
        .w_full()
        .min_w_0()
        .gap(px(if ctx.compact { 10. } else { 14. }))
        .child(card);
    if data.show_preference()
        && let Some(pref) = data.preference
    {
        root = root.child(preference_card(pref, ctx));
    }
    root
}

fn item(sub: &PlanSubscription, ctx: &ViewCtx<'_, '_>) -> Div {
    let style = ctx.style;
    let name = if sub.title.trim().is_empty() {
        "订阅方案"
    } else {
        &sub.title
    };
    let mut title = row()
        .min_w_0()
        .flex_wrap()
        .gap(px(6.))
        .child(style.title(name.to_owned()).min_w_0().truncate())
        .child(if sub.active {
            badge("生效中", style.ok)
        } else if sub.status == "expired" {
            badge("已到期", style.muted)
        } else {
            badge("未生效", style.muted)
        });
    if let Some(id) = sub.plan_id.filter(|&id| {
        ctx.data
            .renewal(id)
            .is_some_and(|current| current.id == sub.id)
            && plan_by_id(ctx.data, id).is_some()
    }) {
        title = title.child(ctx.button(
            ("sub-renew", sub.id as usize),
            Action::Renew(id),
            I::CalendarDays,
            "续费",
            false,
        ));
    }
    let timing = row()
        .flex_wrap()
        .gap(px(6.))
        .child(glyph(I::Clock, 13.).text_color(rgb(style.muted)))
        .child(
            style.note(
                ctx.time(sub.ends_at_ms)
                    .map_or_else(|| "未提供到期时间".into(), |t| format!("{t} 到期")),
            ),
        )
        .when_some(ctx.time(sub.reset_at_ms).filter(|_| sub.active), |d, t| {
            d.child(
                style
                    .note(format!("· {t} 恢复"))
                    .text_color(rgb(style.info)),
            )
        });
    let top = div()
        .flex()
        .w_full()
        .gap(px(8.))
        .when(ctx.compact, |d| d.flex_col().items_start())
        .when(!ctx.compact, |d| d.items_center().justify_between())
        .child(title)
        .child(timing);
    let mut body = stack().w_full().min_w_0().gap(px(8.)).child(top);
    if sub.periods.is_empty() {
        body = body.child(quota_block(sub.used_micro_usd, sub.total_micro_usd, style));
    } else {
        for period in &sub.periods {
            let mut line = row()
                .flex_wrap()
                .gap(px(8.))
                .child(style.note(period.label).text_color(rgb(style.detail)));
            if period.unlimited {
                line = line.child(badge("不限额", style.info));
            }
            if let Some(reset) = ctx.time(period.reset_at_ms).filter(|_| sub.active) {
                line = line.child(style.note(format!("{reset} 恢复")));
            }
            body = body.child(line);
            if !period.unlimited || period.used_micro_usd.is_some() {
                body = body.child(quota_block(
                    period.used_micro_usd,
                    period.total_micro_usd,
                    style,
                ));
            }
        }
    }
    body
}

pub(super) fn quota_ratio(used: Option<i64>, total: Option<i64>) -> Option<f32> {
    let used = used.filter(|n| *n >= 0)?;
    let total = total.filter(|n| *n > 0)?;
    Some((used as f64 / total as f64).clamp(0.0, 1.0) as f32)
}

fn quota_block(used: Option<i64>, total: Option<i64>, style: AccountTheme) -> Div {
    let total = total.filter(|v| *v > 0);
    let ratio = quota_ratio(used, total);
    let fill = if ratio.is_some_and(|r| r >= 0.85) {
        style.warn
    } else {
        style.gold
    };
    let metrics = row()
        .w_full()
        .flex_wrap()
        .gap(px(9.))
        .when_some(used, |d, n| {
            d.child(style.note(format!("已用 {}", wallet(Some(n)))))
        })
        .when_some(total, |d, n| {
            d.child(style.note(format!("总额度 {}", wallet(Some(n)))))
        })
        .when_some(used.zip(total), |d, (u, t)| {
            d.child(
                style
                    .note(format!("剩余 {}", wallet(Some(t.saturating_sub(u).max(0)))))
                    .text_color(rgb(style.text)),
            )
        })
        .when(used.is_none() && total.is_none(), |d| {
            d.child(style.note("未提供额度明细"))
        })
        .when_some(ratio, |d, r| {
            d.child(gap())
                .child(style.note(format!("{}%", (r * 100.).round() as u32)))
        });
    stack()
        .w_full()
        .gap(px(6.))
        .when_some(ratio, |d, r| {
            d.child(
                div()
                    .w_full()
                    .h(px(6.))
                    .rounded(px(3.))
                    .bg(rgb(style.track))
                    .child(div().h_full().rounded(px(3.)).bg(rgb(fill)).w(relative(r))),
            )
        })
        .child(metrics)
}

fn preference_card(selected: Preference, ctx: &ViewCtx<'_, '_>) -> Div {
    let style = ctx.style;
    let mut segments = style.segments().flex_wrap();
    for (index, pref) in PREFERENCES.into_iter().enumerate() {
        segments = segments.child(ctx.segment(
            ("sub-pref", index),
            Action::Preference(pref),
            preference_label(pref),
            selected == pref,
        ));
    }
    let head = div()
        .flex()
        .w_full()
        .gap(px(10.))
        .when(ctx.compact, |d| d.flex_col().items_start())
        .when(!ctx.compact, |d| d.items_center().justify_between())
        .child(
            row()
                .gap(px(6.))
                .child(glyph(I::SlidersHorizontal, 15.).text_color(rgb(style.accent)))
                .child(style.title("扣费顺序")),
        )
        .child(segments);
    let no_live = selected == Preference::SubscriptionOnly
        && !ctx.data.subscriptions.iter().any(|sub| sub.active);
    ctx.card()
        .child(head)
        .child(
            style
                .note(preference_note(selected))
                .text_color(rgb(style.detail)),
        )
        .when(no_live, |d| {
            d.child(ctx.notice(
                I::TriangleAlert,
                style.warn,
                "目前没有生效中的订阅",
                "已选择只用订阅。要继续使用余额，可在这里切换扣费顺序。",
            ))
        })
}
