use super::view_ui::ViewCtx;
use super::*;

pub(super) fn render(decision: &Decision, ctx: &ViewCtx<'_, '_>) -> Div {
    let style = ctx.style;
    let serial = ctx.state.serial;
    match decision {
        Decision::Preference(preference) => ctx
            .card()
            .child(style.title("修改练习账号的扣费顺序"))
            .child(ctx.notice(
                I::SlidersHorizontal,
                style.info,
                preference_label(*preference),
                preference_note(*preference),
            ))
            .child(style.divider())
            .child(
                row()
                    .gap(px(10.))
                    .child(gap())
                    .child(ctx.button("sub-cancel", Action::Cancel, I::ChevronLeft, "取消", false))
                    .child(ctx.button(
                        "sub-confirm",
                        Action::Confirm(serial),
                        I::Check,
                        "确认保存",
                        true,
                    )),
            ),
        Decision::Purchase(purchase) => render_purchase(purchase, ctx),
    }
}

fn render_purchase(order: &Purchase, ctx: &ViewCtx<'_, '_>) -> Div {
    let s = ctx.style;
    let serial = ctx.state.serial;
    let mut card = ctx.card().child(
        row()
            .w_full()
            .gap(px(8.))
            .flex_wrap()
            .child(heading(order.heading()))
            .child(badge("离线演练", s.info))
            .child(gap())
            .child(ctx.button(
                "sub-cancel",
                Action::Cancel,
                I::ChevronLeft,
                "返回套餐",
                false,
            )),
    );
    if let Some(warning) = &order.warning {
        card = card.child(ctx.notice(
            I::TriangleAlert,
            if order.gone { s.bad } else { s.warn },
            if order.gone {
                "套餐已下架"
            } else {
                "本次提交已暂停"
            },
            warning.clone(),
        ));
    }
    card = card.child(s.title(order.title.clone()));
    let Some(plan) = plan_by_id(ctx.data, order.id).filter(|_| !order.gone) else {
        if ctx.state.simulated.is_some() {
            card = card.child(row().child(ctx.button(
                "sub-restore",
                Action::Restore,
                I::RotateCcw,
                "恢复原方案",
                false,
            )));
        }
        return card;
    };
    card = card
        .child(
            row()
                .flex_wrap()
                .gap(px(8.))
                .child(heading(plan.price_text()).text_color(rgb(s.number)))
                .child(s.note(plan.term_text()).text_color(rgb(s.detail))),
        )
        .when(!plan.subtitle.is_empty(), |d| {
            d.child(s.note(plan.subtitle.clone()))
        })
        .when_some(
            ctx.data
                .renewal(order.id)
                .and_then(|sub| ctx.time(sub.ends_at_ms)),
            |d, expiry| d.child(s.note(format!("现有订阅于 {expiry} 到期"))),
        )
        .child(s.divider())
        .child(s.title("选择模拟支付方式"));
    let choices = methods(ctx.data, plan);
    let mut methods_row = s.segments().flex_wrap();
    for (index, method) in choices.iter().enumerate() {
        let selected = order.method.as_ref() == Some(method);
        let label = method.label().to_owned();
        let segment = if order.simulated {
            row()
                .id(("sub-method", index))
                .opacity(if selected { 1. } else { 0.55 })
        } else {
            ctx.action(("sub-method", index), Action::Method(index, serial))
                .aria_label(label.clone())
        };
        methods_row = methods_row.child(s.segment(segment, selected).child(label));
    }
    card = if choices.is_empty() {
        card.child(s.note("暂无可用渠道，请返回套餐列表。"))
    } else {
        card.child(methods_row)
    };
    if may_use_balance(ctx.data, plan) {
        if let Some(text) = ctx.data.balance_line(order.id) {
            card = card.child(s.note(text).text_color(rgb(s.detail)));
        } else {
            card = card.child(s.note("无法直接比较当前余额与套餐价格。"));
        }
        if let Some(amount) = shortfall(ctx.data, plan).filter(|_| !order.simulated) {
            card = card.child(
                row()
                    .flex_wrap()
                    .gap(px(9.))
                    .child(ctx.button(
                        "sub-shortfall",
                        Action::Shortfall(serial),
                        I::Coins,
                        "去充值差额",
                        false,
                    ))
                    .child(s.note(format!("预填至少 ${amount}。充值后请返回并重新确认购买。"))),
            );
        }
    }
    card = card
        .child(s.divider())
        .child(s.note("确认时会再次核对套餐与价格。本次仅供演练，不会真实扣款。"));
    let mut actions = row().w_full().flex_wrap().gap(px(8.));
    if ctx.state.simulated.is_some() {
        actions = actions.child(ctx.button(
            "sub-restore",
            Action::Restore,
            I::RotateCcw,
            "恢复原方案",
            false,
        ));
    }
    if order.proof.is_some() {
        let label = match (order.renewing, order.warning.is_some()) {
            (true, true) => "重新确认模拟续费",
            (true, false) => "确认模拟续费",
            (false, true) => "重新确认模拟购买",
            (false, false) => "确认模拟购买",
        };
        actions = actions.child(gap()).child(ctx.button(
            "sub-confirm",
            Action::Confirm(serial),
            I::Check,
            label,
            true,
        ));
    }
    card = card.child(actions);
    if order.simulated {
        return card.child(ctx.notice(
            I::Info,
            s.info,
            "已模拟套餐变更",
            "点击确认查看复核结果，已变更的方案需再次确认。",
        ));
    }
    if order.proof.is_some() && ctx.state.simulated.is_none() {
        let mut controls = row()
            .flex_wrap()
            .gap(px(7.))
            .child(s.note("模拟确认前的变动"));
        for (index, (label, change)) in CHANGES.into_iter().enumerate() {
            if matches!(change, SampleChange::BalanceOff) && order.method != Some(Method::Balance) {
                continue;
            }
            controls = controls.child(
                ctx.action(("sub-simulate", index), Action::Simulate(index, serial))
                    .px(px(9.))
                    .h(px(29.))
                    .rounded(px(6.))
                    .bg(rgb(s.well))
                    .text_size(px(12.5))
                    .child(label),
            );
        }
        card = card.child(controls);
    }
    card
}
