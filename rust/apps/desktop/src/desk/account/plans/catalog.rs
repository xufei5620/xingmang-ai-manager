use super::view_ui::ViewCtx;
use super::*;

pub(super) fn render(ctx: &ViewCtx<'_, '_>) -> Div {
    let s = ctx.style;
    let data = ctx.data;
    let selected = ctx.state.cycle;
    let visible: Vec<_> = data
        .plans
        .iter()
        .filter(|p| selected.accepts(p.duration_unit()))
        .collect();
    let count = if selected == Cycle::All {
        format!("共 {} 项", data.plans.len())
    } else {
        format!("显示 {} / {} 项", visible.len(), data.plans.len())
    };
    let mut cycles = s.segments().flex_wrap();
    for (index, cycle) in Cycle::ALL.into_iter().enumerate() {
        cycles = cycles.child(ctx.segment(
            ("sub-cycle", index),
            Action::Cycle(cycle),
            cycle.label(),
            selected == cycle,
        ));
    }
    let head = row()
        .w_full()
        .flex_wrap()
        .gap(px(8.))
        .child(s.title("订阅套餐"))
        .child(s.note(count))
        .child(gap())
        .child(cycles);
    let mut section = stack()
        .w_full()
        .min_w_0()
        .gap(px(if ctx.compact { 10. } else { 12. }))
        .child(head);
    if data.account().realm() == Realm::Legacy {
        section = section.child(s.note("历史账号的订阅按分组生效，可在此演练在线购买。"));
    }
    if data.plans.is_empty() {
        return section.child(ctx.card().child(s.note("暂无在售套餐，请稍后刷新。")));
    }
    if visible.is_empty() {
        return section.child(
            ctx.card().child(
                row()
                    .w_full()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(glyph(I::ListFilter, 15.).text_color(rgb(s.muted)))
                    .child(s.title(format!("「{}」周期下暂无匹配套餐", selected.label())))
                    .child(gap())
                    .child(ctx.button(
                        "sub-cycle-reset",
                        Action::Cycle(Cycle::All),
                        I::RefreshCw,
                        "查看全部周期",
                        false,
                    )),
            ),
        );
    }
    if ctx.compact {
        return section.children(visible.iter().map(|p| plan_card(p, ctx)));
    }
    section.children(visible.chunks(2).map(|pair| {
        let mut line = div().flex().w_full().gap(px(12.));
        for plan in pair {
            line = line.child(plan_card(plan, ctx).flex_1());
        }
        if pair.len() == 1 {
            line = line.child(div().flex_1().min_w_0());
        }
        line
    }))
}

fn plan_card(plan: &Plan, ctx: &ViewCtx<'_, '_>) -> Div {
    let s = ctx.style;
    let active = ctx.data.renewal(plan.id);
    let expanded = ctx.state.expanded == Some(plan.id);
    let head = row()
        .w_full()
        .flex_wrap()
        .gap(px(6.))
        .child(s.title(plan.title.clone()).min_w_0().truncate())
        .child(gap())
        .when(active.is_some(), |d| d.child(badge("当前生效", s.ok)));
    let price = row()
        .flex_wrap()
        .gap(px(6.))
        .child(
            div()
                .text_size(px(21.))
                .line_height(px(27.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(s.number))
                .child(plan.price_text()),
        )
        .child(s.note(plan.term_text()).text_color(rgb(s.detail)));
    let mut content = panel(s)
        .w_full()
        .min_w_0()
        .p(px(if ctx.compact { 13. } else { 16. }))
        .gap(px(9.))
        .border_color(rgb(if expanded { s.gold } else { s.line }))
        .child(head)
        .child(price)
        .when(!plan.subtitle.is_empty(), |d| {
            d.child(s.note(plan.subtitle.clone()))
        })
        .when_some(
            active.and_then(|sub| ctx.time(sub.ends_at_ms)),
            |d, expires| {
                d.child(meta_line(
                    I::CalendarDays,
                    s.ok,
                    format!("现有订阅于 {expires} 到期"),
                    s,
                ))
            },
        );
    if may_use_balance(ctx.data, plan) {
        let note = ctx
            .data
            .balance_line(plan.id)
            .unwrap_or_else(|| "可用余额支付，未估算汇率或扣款后余额。".into());
        content = content.child(meta_line(I::Coins, s.info, note, s));
    }
    let available = methods(ctx.data, plan);
    if expanded {
        let mut details = stack()
            .w_full()
            .gap(px(5.))
            .p(px(10.))
            .rounded(px(8.))
            .bg(rgb(s.well));
        if available.is_empty() {
            details = details.child(s.note("暂无可用的支付方式。"));
        } else {
            details = details.child(s.title("可用的模拟支付方式"));
            for method in &available {
                details = details.child(meta_line(I::Check, s.ok, method.label().to_owned(), s));
            }
        }
        content = content.child(details);
    }
    let foot = row()
        .w_full()
        .flex_wrap()
        .gap(px(8.))
        .pt(px(8.))
        .border_t_1()
        .border_color(rgb(s.line))
        .child(ctx.button(
            ("sub-plan-detail", plan.id as usize),
            Action::Expand(plan.id),
            if expanded {
                I::ChevronLeft
            } else {
                I::ChevronRight
            },
            if expanded {
                "收起详情"
            } else {
                "查看详情"
            },
            false,
        ))
        .child(gap())
        .when(!available.is_empty(), |d| {
            d.child(ctx.button(
                ("sub-plan-check", plan.id as usize),
                Action::Select(plan.id),
                I::ShieldCheck,
                if active.is_some() {
                    "模拟续费"
                } else {
                    "模拟购买"
                },
                true,
            ))
        })
        .when(available.is_empty(), |d| d.child(s.note("暂无可用渠道")));
    content.child(foot)
}

fn meta_line(icon: I, tint: u32, text: String, s: AccountTheme) -> Div {
    row()
        .w_full()
        .items_start()
        .gap(px(6.))
        .child(glyph(icon, 13.).text_color(rgb(tint)))
        .child(s.note(text).flex_1().min_w_0().text_color(rgb(s.detail)))
}
