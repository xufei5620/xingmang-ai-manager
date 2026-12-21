//! Native invitation presentation. Keep registration URLs out of the view
//! tree, screenshots and notices. Only the explicit copy action resolves one.
use super::super::view::{AccountTheme, panel};
use super::*;

mod cards;

// The AGY handoff measures the window. Here the workbench already subtracted
// the sidebar and page margins, so all breakpoints use the supplied width.
#[derive(Clone, Copy)]
struct Layout {
    compact: bool,
    two_columns: bool,
    card_padding: f32,
    section_gap: f32,
    code_font_size: f32,
    review_width: f32,
    stack_actions: bool,
}

impl Layout {
    fn new(width: f32) -> Self {
        let compact = width <= 760.;
        Self {
            compact,
            two_columns: width >= 780.,
            card_padding: if compact { 14. } else { 18. },
            section_gap: if compact { 12. } else { 16. },
            code_font_size: if compact { 20. } else { 24. },
            review_width: if compact { 440. } else { 480. },
            stack_actions: width <= 560.,
        }
    }
}

pub(super) fn money(dollars: &str) -> String {
    // Pad short amounts for readability. Never round away the fraction of a
    // legacy whole-balance transfer or a single quota unit.
    match dollars.split_once('.') {
        None => format!("${dollars}.00"),
        Some((_, fraction)) if fraction.len() == 1 => format!("${dollars}0"),
        _ => format!("${dollars}"),
    }
}

fn valid_rate(rate: Option<&str>) -> Option<&str> {
    rate.filter(|text| text.parse::<f64>().is_ok_and(|n| n.is_finite() && n > 0.))
}

pub(super) fn rule_text(rate: Option<&str>) -> String {
    match valid_rate(rate) {
        Some(value) => format!("好友通过您的链接注册并充值，您将获得充值金额的 {value}%。"),
        None => "好友通过您的链接注册并充值后，您将获得返利。".into(),
    }
}

struct Surface<'a, 'window> {
    desk: &'a Desk,
    state: &'a State,
    style: AccountTheme,
    stamp: Stamp,
    layout: Layout,
    cx: &'a Context<'window, Desk>,
}

impl Desk {
    pub(in crate::desk::account) fn invite_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let state = &a.invite;
        let style = AccountTheme::new(self.light);
        let ui = Surface {
            desk: self,
            state,
            style,
            stamp: state.stamp(a.generation),
            layout: Layout::new(width),
            cx,
        };
        let heading = row()
            .flex_wrap()
            .gap(px(10.))
            .child(ui.button(
                "invite-back",
                Action::Back,
                I::ArrowLeft,
                if state.nested() {
                    "返回"
                } else {
                    "个人中心"
                },
                false,
                true,
            ))
            .child(style.title("邀请好友").text_size(px(17.)))
            .child(gap())
            .when(!state.nested(), |r| {
                r.child(ui.button(
                    "invite-refresh",
                    Action::Refresh,
                    I::RefreshCw,
                    "刷新",
                    false,
                    state.pending.is_none(),
                ))
            });
        let root = stack()
            .w_full()
            .min_w_0()
            .gap(px(ui.layout.section_gap))
            .child(heading)
            .when_some(state.message.as_ref(), |d, (ok, message)| {
                let tint = if *ok { style.ok } else { style.warn };
                d.child(
                    row()
                        .id("invite-notice")
                        .role(if *ok { Role::Status } else { Role::Alert })
                        .aria_label(message.clone())
                        .w_full()
                        .min_w_0()
                        .gap(px(8.))
                        .px(px(12.))
                        .py(px(9.))
                        .rounded(px(8.))
                        .bg(rgba((tint << 8) | 0x16))
                        .child(
                            glyph(
                                if *ok {
                                    I::CircleCheck
                                } else {
                                    I::TriangleAlert
                                },
                                15.,
                            )
                            .text_color(rgb(tint)),
                        )
                        .child(
                            style
                                .note(message.clone())
                                .flex_1()
                                .min_w_0()
                                .text_color(rgb(tint)),
                        ),
                )
            });
        if state.pending.is_some() {
            return root.child(
                panel(style)
                    .p(px(20.))
                    .child(style.note("正在读取邀请信息…")),
            );
        }
        let Some(page) = a.profile().and_then(|profile| state.page(profile.account)) else {
            return root.child(
                panel(style)
                    .p(px(20.))
                    .gap(px(6.))
                    .child(style.title("暂时无法显示邀请信息"))
                    .child(style.note("请刷新后再试。")),
            );
        };
        if state.nested() {
            return root.child(ui.review(page));
        }
        root.child(ui.summary(page))
            .child(ui.rules(page))
            .when(a.realm == Realm::Legacy && !page.invitees.is_empty(), |d| {
                d.child(ui.records(page))
            })
    }
}

impl Surface<'_, '_> {
    fn button(
        &self,
        id: &'static str,
        action: Action,
        icon: I,
        label: &'static str,
        primary: bool,
        enabled: bool,
    ) -> Stateful<Div> {
        let control = if enabled {
            self.desk.account_action(id, Do::Invite(action), self.cx)
        } else {
            row()
                .id(id)
                .role(Role::Button)
                .flex_shrink_0()
                .opacity(0.48)
        };
        self.style
            .button(control.aria_label(label), icon, label, primary)
    }

    fn review(&self, page: &InvitePage) -> Div {
        let style = self.style;
        let amount = self.state.amount(page, self.cx);
        let composing = self.state.composing(self.cx);
        let label = if composing {
            "核对转入金额".into()
        } else {
            format!(
                "是否将 {} 返利转入余额？",
                money(&page.title_amount(&amount))
            )
        };
        let validation = page.preview(&amount);
        let ready =
            !composing && validation.is_ok() && self.state.practice(self.desk.account.online);
        let field = if let Some(input) = self.state.input() {
            div().w_full().child(
                Styled::h(
                    Input::new(input)
                        .aria_label("转入金额（美元）")
                        .cleanable(true),
                    px(36.),
                )
                .w_full()
                .font_family(FONT)
                .text_size(px(14.))
                .rounded(px(7.))
                .text_color(rgb(style.text))
                .border_1()
                .border_color(rgb(if !composing && validation.is_err() {
                    style.bad
                } else {
                    style.border
                }))
                .bg(rgb(style.pick(0xffffff, 0x101116))),
            )
        } else {
            row()
                .w_full()
                .flex_wrap()
                .gap(px(8.))
                .rounded(px(7.))
                .px(px(12.))
                .py(px(9.))
                .bg(rgb(style.well))
                .child(glyph(I::Lock, 15.).text_color(rgb(style.muted)))
                .child(style.title(money(&page.available)))
                .child(gap())
                .child(style.note("历史账号仅支持全额转入"))
        };
        panel(style)
            .w_full()
            .max_w(px(self.layout.review_width))
            .p(px(if self.layout.compact { 16. } else { 20. }))
            .gap(px(if self.layout.compact { 10. } else { 14. }))
            .child(
                row()
                    .gap(px(10.))
                    .child(
                        row()
                            .size(px(28.))
                            .flex_shrink_0()
                            .justify_center()
                            .rounded(px(8.))
                            .bg(rgb(style.soft))
                            .child(glyph(I::Coins, 15.).text_color(rgb(style.accent))),
                    )
                    .child(
                        style
                            .title(label)
                            .flex_1()
                            .min_w_0()
                            .text_size(px(16.))
                            .line_height(px(22.)),
                    ),
            )
            .child(style.note("转入后可用于调用模型和工具，无法转回返利。本次仅更新练习账号。"))
            .when(!page.whole_only(), |d| {
                d.child(
                    row()
                        .w_full()
                        .min_w_0()
                        .flex_wrap()
                        .gap(px(8.))
                        .px(px(12.))
                        .py(px(9.))
                        .rounded(px(9.))
                        .bg(rgb(style.well))
                        .child(style.note("当前可转入余额").text_color(rgb(style.detail)))
                        .child(gap())
                        .child(
                            style
                                .title(money(&page.available))
                                .text_color(rgb(style.number)),
                        ),
                )
            })
            .child(
                row()
                    .flex_wrap()
                    .gap(px(6.))
                    .child(style.title("转入金额（美元）"))
                    .child(gap())
                    .when(!page.whole_only(), |r| {
                        r.child(
                            self.button(
                                "invite-transfer-fill-max",
                                Action::FillMax(self.stamp),
                                I::Check,
                                "全部填入",
                                false,
                                !composing && amount != page.available,
                            )
                            .h(px(28.)),
                        )
                    }),
            )
            .child(field)
            .when(composing, |d| {
                d.child(
                    style
                        .note("请先完成输入，再核对转入金额。")
                        .id("invite-ime")
                        .role(Role::Status),
                )
            })
            .when_some(validation.err().filter(|_| !composing), |d, error| {
                d.child(
                    style
                        .note(error.message())
                        .text_color(rgb(style.bad))
                        .id("invite-amount-error")
                        .role(Role::Alert),
                )
            })
            .child(
                row()
                    .w_full()
                    .justify_end()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(self.button(
                        "invite-review-cancel",
                        Action::Cancel(self.stamp),
                        I::X,
                        "取消",
                        false,
                        true,
                    ))
                    .child(self.button(
                        "invite-review-confirm",
                        Action::Confirm(self.stamp),
                        I::Check,
                        "确认转入",
                        true,
                        ready,
                    )),
            )
    }
}
