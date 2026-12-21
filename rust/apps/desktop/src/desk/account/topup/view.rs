//! Native account controls adapted from the wallet handoff. All amounts and
//! channel eligibility come from the service snapshot for this login.
use super::super::view::{AccountTheme, panel};
use super::*;

pub(super) fn method_label(method: &Method) -> String {
    let label = method.name.trim();
    let label = if label.is_empty() {
        method.id.trim()
    } else {
        label
    };
    let key: String = label
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '_'))
        .collect();
    match key.to_ascii_lowercase().as_str() {
        "alipay" => "支付宝".into(),
        "wechatpay" | "wechat" | "wxpay" => "微信支付".into(),
        "qqpay" => "QQ 钱包".into(),
        _ => label.to_owned(),
    }
}

pub(super) struct Surface<'a, 'b> {
    pub desk: &'a Desk,
    pub state: &'a State,
    pub style: AccountTheme,
    pub compact: bool,
    pub practice: bool,
    pub cx: &'a Context<'b, Desk>,
}

impl Desk {
    pub(in crate::desk::account) fn topup_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let state = &self.account.topup;
        let style = AccountTheme::new(self.light);
        let ui = Surface {
            desk: self,
            state,
            style,
            compact: width < 760.,
            practice: !self.account.online && state.practice(),
            cx,
        };
        let root = stack().w_full().min_w_0().gap(px(12.));
        if !state.active()
            || !state.service.as_ref().is_some_and(Topup::current)
            || self
                .account
                .profile()
                .is_none_or(|p| Some(p.account) != state.owner)
        {
            return root.child(style.note("正在同步当前账号的充值选项…"));
        }
        let root = root.when_some(state.message.as_ref(), |d, (ok, text)| {
            d.child(ui.notice(if *ok { style.ok } else { style.bad }, text.clone()))
        });
        if state.loading() {
            return root.child(
                panel(style)
                    .p(px(18.))
                    .child(style.note("正在读取充值选项…")),
            );
        }
        let Some(info) = &state.info else {
            return root.child(
                panel(style).p(px(18.)).child(
                    row()
                        .flex_wrap()
                        .gap(px(10.))
                        .child(style.title("暂时无法获取充值选项"))
                        .child(gap())
                        .child(style.button(
                            ui.action("wallet-options-retry", Action::Refresh, true),
                            I::RefreshCw,
                            "重试",
                            false,
                        )),
                ),
            );
        };
        match &state.mode {
            Mode::Review(approval) => return root.child(ui.review(approval)),
            Mode::Redeem(field) => return root.child(ui.redeem(field)),
            Mode::Form => {}
        }
        let controls = row()
            .flex_wrap()
            .gap(px(8.))
            .child(
                style
                    .note(if ui.practice {
                        "仅供练习，不会付款或改变真实余额。"
                    } else {
                        "本版本仅支持查看充值选项与报价。"
                    })
                    .text_color(rgb(style.info)),
            )
            .child(gap())
            .when(ui.practice && info.redeem_enabled(), |d| {
                d.child(style.button(
                    ui.action("wallet-redeem-open", Action::OpenRedeem, !state.checking()),
                    I::Coins,
                    "兑换充值码",
                    false,
                ))
            })
            .child(style.button(
                ui.action("wallet-refresh", Action::Refresh, !state.checking()),
                I::RefreshCw,
                "刷新",
                false,
            ));
        let root = root.child(controls);
        let Some(method) = state.current_method() else {
            return root.child(
                panel(style)
                    .p(px(18.))
                    .gap(px(8.))
                    .child(style.title("暂无可用的支付方式"))
                    .child(style.note("请稍后刷新充值选项。")),
            );
        };
        let options = ui.options(info, method);
        let summary = ui.summary(info, method);
        root.child(if ui.compact {
            stack().w_full().gap(px(12.)).child(options).child(summary)
        } else {
            row()
                .w_full()
                .items_start()
                .gap(px(14.))
                .child(options.flex_1())
                .child(
                    summary
                        .w(px((width * 0.38).clamp(290., 360.)))
                        .flex_shrink_0(),
                )
        })
    }
}

impl Surface<'_, '_> {
    pub(super) fn action(
        &self,
        id: impl Into<ElementId>,
        action: Action,
        enabled: bool,
    ) -> Stateful<Div> {
        if enabled {
            self.desk.account_action(id, Do::Topup(action), self.cx)
        } else {
            row()
                .id(id)
                .gap(px(8.))
                .rounded(px(8.))
                .flex_shrink_0()
                .opacity(0.48)
        }
    }

    pub(super) fn notice(&self, tone: u32, text: impl IntoElement) -> Div {
        row()
            .w_full()
            .items_start()
            .gap(px(8.))
            .px(px(12.))
            .py(px(9.))
            .rounded(px(8.))
            .bg(rgba((tone << 8) | 0x16))
            .child(
                glyph(I::Info, 15.)
                    .mt(px(2.))
                    .flex_shrink_0()
                    .text_color(rgb(tone)),
            )
            .child(
                self.style
                    .note(text)
                    .flex_1()
                    .min_w_0()
                    .text_color(rgb(tone))
                    .line_height(px(19.)),
            )
    }

    fn field(&self, field: &Entity<InputState>, label: &'static str, cleanable: bool) -> Input {
        let s = self.style;
        Styled::h(
            Input::new(field).aria_label(label).cleanable(cleanable),
            px(35.),
        )
        .w_full()
        .font_family(FONT)
        .text_size(px(13.))
        .rounded(px(7.))
        .text_color(rgb(s.text))
        .border_1()
        .border_color(rgb(s.border))
        .bg(rgb(s.pick(0xffffff, 0x101116)))
    }

    fn redeem(&self, field: &Entity<InputState>) -> Div {
        let s = self.style;
        let help = if self.desk.account.realm == Realm::Legacy {
            "余额用 SAMPLE-BALANCE，订阅用 SAMPLE-PLAN，并发额度用 SAMPLE-CONCURRENCY。"
        } else {
            "余额练习码为 SAMPLE-BALANCE。"
        };
        panel(s)
            .w_full()
            .max_w(px(560.))
            .p(px(18.))
            .gap(px(12.))
            .child(s.title("兑换示例充值码"))
            .child(s.note(help))
            .child(self.field(field, "示例充值码", false))
            .child(s.note("每个练习码只能使用一次。请勿输入真实充值码。"))
            .child(
                row()
                    .flex_wrap()
                    .justify_end()
                    .gap(px(8.))
                    .child(s.button(
                        self.action("wallet-redeem-cancel", Action::Cancel, true),
                        I::X,
                        "取消",
                        false,
                    ))
                    .child(s.button(
                        self.action(
                            "wallet-redeem-submit",
                            Action::Redeem(self.desk.account.generation, self.state.attempt),
                            self.practice,
                        ),
                        I::Check,
                        "确认兑换",
                        true,
                    )),
            )
    }

    fn options(&self, info: &Info, method: &Method) -> Div {
        let s = self.style;
        let state = self.state;
        let star = self.desk.account.realm == Realm::Xingmang;
        let symbol = if star { "$" } else { "¥" };
        let custom = state.custom(self.cx);
        let amount = info.amount(&method.id, state.preset, &custom);
        let mut card = panel(s)
            .p(px(if self.compact { 14. } else { 18. }))
            .gap(px(12.));
        if !info.presets().is_empty() {
            let mut grid = div().flex().flex_wrap().gap(px(8.));
            for (index, &tier) in info.presets().iter().enumerate() {
                let selected = custom.is_empty() && state.preset == Some(tier);
                let available = tier >= method.minimum;
                let key = Selection {
                    method: method.id.clone(),
                    amount: tier,
                };
                let estimate = state.estimate(&key);
                let offer = estimate
                    .and_then(Option::as_ref)
                    .map_or_else(|| info.offer(tier), |q| *q.offer());
                let payment = match estimate {
                    _ if !available => format!("最低 {symbol}{}", method.minimum),
                    Some(Some(q)) => format!("实付 {}", quote::payable(q.payable_cny())),
                    Some(None) => "报价暂不可用".into(),
                    None => "实付待定".into(),
                };
                let title = format!("{symbol}{tier}");
                let credit =
                    (!star).then(|| format!("到账 {}", quote::credited(offer.credited_usd)));
                let bonus = offer
                    .gift
                    .map(|g| format!("赠 {} · +{}%", quote::credited(g.usd), g.percent));
                let label = [
                    Some(title.as_str()),
                    credit.as_deref(),
                    Some(payment.as_str()),
                    bonus.as_deref(),
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("，");
                grid = grid.child(
                    self.action(("wallet-tier", index), Action::Preset(tier), available)
                        .aria_label(label)
                        .aria_selected(selected)
                        .flex_col()
                        .items_start()
                        .gap(px(4.))
                        .flex_1()
                        .min_w(px(if self.compact { 130. } else { 122. }))
                        .px(px(10.))
                        .py(px(9.))
                        .rounded(px(9.))
                        .border_1()
                        .border_color(rgb(if selected { s.accent } else { s.line }))
                        .bg(rgb(if selected { s.soft } else { s.well }))
                        .child(
                            s.title(title)
                                .text_size(px(16.))
                                .text_color(rgb(if selected { s.accent } else { s.number })),
                        )
                        .when_some(credit, |d, v| d.child(s.note(v).text_color(rgb(s.detail))))
                        .child(s.note(payment))
                        .when_some(bonus, |d, b| d.child(badge(b, s.ok))),
                );
            }
            card = card
                .child(
                    row()
                        .flex_wrap()
                        .gap(px(8.))
                        .child(s.title("选择充值档位"))
                        .child(gap())
                        .child(s.note(if star {
                            "到账美元"
                        } else {
                            "充值人民币"
                        })),
                )
                .child(grid);
        }
        if let Ok(value) = amount
            && let Some(next) = info.incentive(value)
            && next.target >= method.minimum
        {
            card = card.child(
                row()
                    .w_full()
                    .flex_wrap()
                    .gap(px(8.))
                    .px(px(12.))
                    .py(px(8.))
                    .rounded(px(8.))
                    .bg(rgb(s.soft))
                    .child(glyph(I::Zap, 15.).text_color(rgb(s.accent)))
                    .child(
                        s.note(next.text())
                            .flex_1()
                            .min_w(px(128.))
                            .text_color(rgb(s.accent)),
                    )
                    .child(s.button(
                        self.action("wallet-next-tier", Action::Incentive(next.target), true),
                        I::ArrowRight,
                        "切换此档",
                        false,
                    )),
            );
        }
        if let Some(fields) = &state.fields {
            let unit = if star { "到账美元" } else { "人民币" };
            card = card.child(
                stack()
                    .gap(px(6.))
                    .child(
                        row()
                            .flex_wrap()
                            .gap(px(8.))
                            .child(s.title(format!("自定义金额（{unit}）")))
                            .child(gap())
                            .child(s.note(format!("最低 {symbol}{}，仅限整数", method.minimum))),
                    )
                    .child(self.field(&fields.amount, "自定义充值金额", true))
                    .when_some(amount.err(), |d, err| {
                        d.child(s.note(err.message()).text_color(rgb(s.bad)))
                    }),
            );
        }
        let mut choices = div().flex().flex_wrap().gap(px(8.));
        for (index, item) in info.methods().iter().enumerate() {
            let selected = method.id == item.id;
            let label = method_label(item);
            let minimum = format!("最低 {symbol}{}", item.minimum);
            choices = choices.child(
                self.action(("wallet-method", index), Action::Method(index), true)
                    .aria_label(format!("{label}，{minimum}"))
                    .aria_selected(selected)
                    .min_w(px(132.))
                    .flex_1()
                    .px(px(12.))
                    .py(px(9.))
                    .border_1()
                    .border_color(rgb(if selected { s.accent } else { s.line }))
                    .bg(rgb(if selected { s.soft } else { s.well }))
                    .child(
                        glyph(
                            if selected {
                                I::CircleCheck
                            } else {
                                I::CreditCard
                            },
                            16.,
                        )
                        .flex_shrink_0()
                        .text_color(rgb(if selected {
                            s.accent
                        } else {
                            s.muted
                        })),
                    )
                    .child(
                        stack()
                            .min_w_0()
                            .gap(px(2.))
                            .child(s.title(label).truncate())
                            .child(s.note(minimum)),
                    ),
            );
        }
        card.child(s.divider())
            .child(s.title("支付方式"))
            .child(choices)
    }
}
