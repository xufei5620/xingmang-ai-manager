use super::super::view::{AccountTheme, panel};
use super::*;

pub(super) fn clock(until: u64, now: u64) -> String {
    let seconds = until.saturating_sub(now).div_ceil(1000);
    format!("{:02}:{:02}", seconds / 60, seconds % 60)
}

fn detail(style: AccountTheme, key: &'static str, text: String) -> Div {
    row()
        .w_full()
        .gap(px(14.))
        .child(style.note(key).flex_shrink_0().text_size(px(13.)))
        .child(gap())
        .child(div().min_w_0().truncate().text_size(px(14.)).child(text))
}

pub(super) fn notice_copy(status: Status, purpose: Purpose) -> (&'static str, &'static str) {
    match status {
        Status::Closed { reason, confirming } => {
            let title = match reason {
                CloseReason::TimeLimit => "演示收银台已到时关闭",
                CloseReason::PageExpired | CloseReason::PageFailed => "演示支付页面已关闭",
                CloseReason::User | CloseReason::AccountSwitch => "演示收银台已关闭",
            };
            let body = if confirming {
                "订单仍在后台查询，关闭收银台不会取消订单。"
            } else {
                "无法自动核对这笔订单，可在「我的订单」中查看。"
            };
            (title, body)
        }
        Status::Success if purpose == Purpose::Subscription => {
            ("演示订阅已开通", "模拟订单已确认，未扣除真实余额。")
        }
        Status::Success => ("演示充值已到账", "模拟订单已确认，未扣除真实余额。"),
        Status::Expired => ("演示订单已过期", "本次演示已结束，可重新创建订单。"),
        Status::Failed => ("演示支付失败", "本次演示已结束，可在「我的订单」中核对。"),
        Status::Unconfirmed => (
            "演示订单待确认",
            "后台查询已结束，可在「我的订单」中查看最新状态。",
        ),
        Status::OpenFailed(_) => ("演示收银台未能打开", "未产生真实扣款，请稍后重试。"),
    }
}

impl Desk {
    pub(in crate::desk::account) fn checkout_view(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let state = &a.checkout;
        let style = AccountTheme::new(self.light);
        let Some(slip) = state
            .slip
            .as_ref()
            .filter(|s| state.active() && s.current(a))
        else {
            return style.note("本次演示已结束。");
        };
        let pad = px(if width < 470. { 15. } else { 22. });
        let (item, detail_label) = match slip.purpose {
            Purpose::Topup => ("余额充值", "预计到账"),
            Purpose::Subscription => ("购买订阅", "订阅套餐"),
        };
        let mode = match slip.kind {
            Kind::QrCode => "扫码演示",
            Kind::Url => "跳转演示",
            Kind::Form => "表单演示",
        };
        let header = row()
            .flex_wrap()
            .gap(px(8.))
            .child(glyph(I::ShieldCheck, 20.).text_color(rgb(style.accent)))
            .child(heading("收银台"))
            .child(gap())
            .child(badge("离线演示 · 无法付款", style.info));
        let amount = style
            .amount_card()
            .w_full()
            .gap(px(8.))
            .p(pad)
            .child(
                row()
                    .flex_wrap()
                    .gap(px(6.))
                    .child(style.title(item))
                    .child(gap())
                    .child(badge("等待支付结果", style.warn)),
            )
            .child(style.note("模拟应付金额"))
            .child(
                div()
                    .text_size(px(30.))
                    .line_height(px(38.))
                    .text_color(rgb(style.number))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(slip.amount.clone().unwrap_or_else(|| "—".into())),
            )
            .when_some(slip.detail.as_ref(), |d, label| {
                d.child(detail(style, detail_label, label.clone()))
            })
            .child(style.divider())
            .child(detail(
                style,
                "支付方式",
                slip.method
                    .as_ref()
                    .map_or_else(|| mode.to_owned(), |method| format!("{method} · {mode}")),
            ))
            .child(detail(
                style,
                "订单号",
                slip.trade_no.clone().unwrap_or_else(|| "暂无订单号".into()),
            ))
            .when_some(slip.deadline.as_ref(), |d, value| {
                d.child(detail(style, "订单到期时间", value.clone()))
            })
            .when_some(state.monitor.deadline_ms(), |d, until| {
                d.child(detail(style, "收银台剩余时间", clock(until, now_ms())))
            });
        let explanation = if state.monitor.confirming() {
            "本次演示不会扣款。关闭收银台后，仍会在后台查询这笔模拟订单，最长 15 分钟。"
        } else {
            "本次演示不会扣款。无法自动核对这笔订单，可在关闭后查看「我的订单」。"
        };
        let card = panel(style)
            .w_full()
            .max_w(px(550.))
            .gap(px(15.))
            .p(pad)
            .child(header)
            .child(amount)
            .child(style.note(explanation).line_height(px(20.)))
            .child(
                style
                    .button(
                        self.account_action("checkout-close", slip.action(Command::Close), cx),
                        I::X,
                        "关闭收银台",
                        true,
                    )
                    .w_full(),
            );
        row().w_full().justify_center().child(card)
    }

    pub(in crate::desk::account) fn checkout_notice(&self, cx: &Context<Self>) -> Option<Div> {
        let a = &self.account;
        let state = &a.checkout;
        let slip = state
            .slip
            .as_ref()
            .filter(|s| !state.active() && s.current(a))?;
        let status = state.notice?;
        let style = AccountTheme::new(self.light);
        let (title, text) = notice_copy(status, slip.purpose);
        let tint = match status {
            Status::Success => style.ok,
            Status::Failed | Status::OpenFailed(_) => style.bad,
            Status::Expired | Status::Unconfirmed => style.warn,
            Status::Closed { .. } => style.info,
        };
        let hide = Command::Hide {
            following: state.monitor.after_close(),
        };
        Some(
            panel(style)
                .w_full()
                .gap(px(7.))
                .p(px(14.))
                .child(
                    row()
                        .flex_wrap()
                        .gap(px(8.))
                        .child(style.title(title).text_color(rgb(tint)))
                        .child(gap())
                        .child(style.button(
                            self.account_action(
                                "checkout-orders",
                                slip.action(Command::Orders),
                                cx,
                            ),
                            I::FileText,
                            "查看我的订单",
                            false,
                        ))
                        .child(style.button(
                            self.account_action("checkout-hide", slip.action(hide), cx),
                            I::X,
                            "收起",
                            false,
                        )),
                )
                .child(style.note(text))
                .when_some(slip.trade_no.as_ref(), |d, trade| {
                    d.child(style.note(format!("订单号  {trade}")).truncate())
                }),
        )
    }
}
