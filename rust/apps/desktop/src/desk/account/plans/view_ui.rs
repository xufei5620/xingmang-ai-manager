//! Layout shared by the AGY subscription cards and the native review. Reuse
//! account_action for keyboard focus, account guards and window probes.
use super::*;
use xingmang_billing_core::calendar::Calendar;

pub(super) struct ViewCtx<'a, 'window> {
    pub desk: &'a Desk,
    pub cx: &'a Context<'window, Desk>,
    pub style: AccountTheme,
    pub compact: bool,
    pub state: &'a State,
    pub data: &'a PlanPage,
    clock: Option<Calendar>,
}

impl ViewCtx<'_, '_> {
    pub(super) fn action(&self, id: impl Into<ElementId>, action: Action) -> Stateful<Div> {
        self.desk.account_action(id, Do::Plans(action), self.cx)
    }
    pub(super) fn button(
        &self,
        id: impl Into<ElementId>,
        action: Action,
        icon: I,
        label: &'static str,
        primary: bool,
    ) -> Stateful<Div> {
        self.style.button(
            self.action(id, action).aria_label(label),
            icon,
            label,
            primary,
        )
    }
    pub(super) fn segment(
        &self,
        id: impl Into<ElementId>,
        action: Action,
        label: &'static str,
        selected: bool,
    ) -> Stateful<Div> {
        self.style
            .segment(self.action(id, action).aria_label(label), selected)
            .child(label)
    }
    pub(super) fn card(&self) -> Div {
        panel(self.style)
            .w_full()
            .p(px(if self.compact { 13. } else { 18. }))
            .gap(px(if self.compact { 9. } else { 12. }))
    }
    pub(super) fn notice(
        &self,
        icon: I,
        tint: u32,
        title: impl IntoElement,
        body: impl IntoElement,
    ) -> Div {
        row()
            .w_full()
            .items_start()
            .gap(px(10.))
            .p(px(12.))
            .rounded(px(9.))
            .bg(rgba((tint << 8) | self.style.pick(0x16, 0x22)))
            .child(glyph(icon, 16.).text_color(rgb(tint)))
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(self.style.title(title).text_color(rgb(tint)))
                    .child(self.style.note(body).text_color(rgb(self.style.detail))),
            )
    }
    pub(super) fn time(&self, ms: Option<i64>) -> Option<String> {
        self.clock.as_ref()?.local_time(ms?.div_euclid(1_000))
    }
}

impl Desk {
    pub(in crate::desk::account) fn plans_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let a = &self.account;
        let state = &a.plans;
        let data = a
            .profile()
            .and_then(|profile| state.loaded(profile.account));
        let Some(data) = data.filter(|_| !a.online) else {
            return panel(style)
                .p(px(18.))
                .gap(px(12.))
                .child(style.title(if a.online {
                    "订阅与套餐"
                } else {
                    "暂时无法读取订阅与套餐"
                }))
                .child(
                    style.note(
                        state
                            .problem
                            .unwrap_or("当前账号的订阅信息已过期，请重新读取。"),
                    ),
                )
                .when(!a.online, |d| {
                    d.child(row().child(style.button(
                        self.account_action("sub-retry", Do::Plans(Action::Refresh), cx),
                        I::RefreshCw,
                        "重新加载",
                        true,
                    )))
                });
        };
        let ctx = ViewCtx {
            desk: self,
            cx,
            style,
            compact: width < 760.,
            state,
            data,
            clock: Calendar::local(jiff::Timestamp::now().as_second()).ok(),
        };
        if let Some(decision) = &state.decision {
            return review::render(decision, &ctx);
        }
        let header = row()
            .w_full()
            .flex_wrap()
            .gap(px(8.))
            .child(style.title("订阅与套餐"))
            .child(badge("离线演练", style.info))
            .child(style.note("仅更新示例数据，不会实际付款。"))
            .child(gap())
            .when(state.simulated.is_some(), |r| {
                r.child(ctx.button(
                    "sub-restore",
                    Action::Restore,
                    I::RotateCcw,
                    "恢复原方案",
                    false,
                ))
            })
            .child(ctx.button("sub-refresh", Action::Refresh, I::RefreshCw, "刷新", false));
        stack()
            .w_full()
            .min_w_0()
            .gap(px(if ctx.compact { 10. } else { 14. }))
            .text_color(rgb(style.text))
            .child(header)
            .child(status::render(&ctx))
            .child(catalog::render(&ctx))
    }
}
