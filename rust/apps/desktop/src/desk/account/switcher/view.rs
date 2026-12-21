use super::*;
use crate::desk::account::view::{AccountTheme, panel};

mod review;

struct View<'a, 'b> {
    desk: &'a Desk,
    cx: &'a Context<'b, Desk>,
    state: &'a State,
    style: AccountTheme,
    compact: bool,
}

impl Desk {
    pub(in crate::desk::account) fn switch_view(&self, width: f32, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let a = &self.account;
        let state = &a.switcher;
        let v = View {
            desk: self,
            cx,
            state,
            style,
            compact: width < 820.,
        };
        let list = state.stage == Stage::List;
        let mut body = stack().w_full().gap(px(12.)).child(
            row()
                .gap(px(12.))
                .flex_wrap()
                .child(
                    v.action("switch-back", Action::Back)
                        .h(px(30.))
                        .px(px(6.))
                        .text_size(px(13.))
                        .text_color(rgb(style.detail))
                        .child(glyph(I::ChevronLeft, 15.))
                        .child(if list { "账号概览" } else { "返回列表" }),
                )
                .child(style.title("切换账号"))
                .child(gap())
                .when(!a.online, |d| d.child(badge("仅本次练习", style.info))),
        );
        if a.online {
            return body.child(
                panel(style)
                    .p(px(18.))
                    .gap(px(10.))
                    .child(style.title("联网版暂不支持保存多个登录"))
                    .child(style.note("如需使用另一个账号，请返回概览退出登录，再登录目标账号。")),
            );
        }
        let Ok(scope) = a.checked_switch() else {
            return body.child(style.note("登录状态已变化，请返回账号概览后重试。"));
        };
        if !list {
            return body.child(v.review());
        }
        if let Some((owner, report)) = &state.report
            && *owner == scope
        {
            body = body.child(v.result(report));
        }
        body.child(
            div()
                .flex()
                .gap(px(14.))
                .when(v.compact, |d| d.flex_col())
                .child(v.accounts(scope.account))
                .child(v.tools()),
        )
    }
}

impl View<'_, '_> {
    fn action(&self, id: impl Into<ElementId>, action: Action) -> Stateful<Div> {
        self.desk.account_action(id, Do::Switch(action), self.cx)
    }

    fn choose(&self, id: impl Into<ElementId>, intent: Intent) -> Stateful<Div> {
        self.action(id, Action::Choose(self.state.revision, intent))
    }

    fn accounts(&self, active: AccountId) -> Div {
        let style = self.style;
        let realm = match active.realm() {
            Realm::Xingmang => "星芒账号",
            Realm::Legacy => "历史账号",
        };
        let mut card = panel(style)
            .min_w_0()
            .p(px(18.))
            .gap(px(14.))
            .when(!self.compact, |d| d.flex_1())
            .child(
                row()
                    .gap(px(8.))
                    .child(glyph(I::CircleUserRound, 17.))
                    .child(style.title("已保存账号"))
                    .child(gap())
                    .child(style.note(realm)),
            );
        if let Some(session) = &self.desk.account.session {
            card = card.child(
                row()
                    .gap(px(10.))
                    .p(px(12.))
                    .rounded(px(8.))
                    .bg(rgb(style.soft))
                    .child(glyph(I::Check, 15.).text_color(rgb(style.accent)))
                    .child(
                        style
                            .title(display_name(session).to_owned())
                            .flex_1()
                            .min_w_0()
                            .truncate(),
                    )
                    .child(badge("当前账号", style.ok)),
            );
        }
        for row_data in &self.state.saved {
            let id = row_data.id;
            let n = id.user_id() as usize;
            let expired = row_data.session.is_none();
            let operation = if expired {
                style.button(
                    self.choose(("switch-relogin", n), Intent::Relogin(id)),
                    I::RefreshCw,
                    "重新登录",
                    true,
                )
            } else {
                style.button(
                    self.choose(("switch-use", n), Intent::Switch(id)),
                    I::ArrowRight,
                    "切换",
                    true,
                )
            };
            let info = row()
                .gap(px(8.))
                .child(
                    style
                        .title(row_data.name.clone())
                        .min_w_0()
                        .flex_1()
                        .truncate(),
                )
                .when(expired, |d| d.child(badge("登录已失效", style.warn)))
                .child(
                    self.choose(("switch-remove", n), Intent::Remove(id))
                        .aria_label(format!("移除保存的账号「{}」", row_data.name))
                        .h(px(30.))
                        .px(px(6.))
                        .text_color(rgb(style.bad))
                        .text_size(px(13.))
                        .child(glyph(I::Trash, 14.))
                        .child("移除"),
                );
            let buttons = row()
                .gap(px(8.))
                .flex_wrap()
                .when(!expired, |d| {
                    d.child(
                        self.choose(("switch-expire", n), Intent::Expire(id))
                            .h(px(30.))
                            .text_size(px(13.))
                            .text_color(rgb(style.detail))
                            .child("模拟过期"),
                    )
                })
                .child(gap())
                .child(operation);
            card = card.child(stack().gap(px(8.)).child(info).child(buttons));
        }
        if let Some(target) = self.state.additional(active) {
            card = card
                .child(style.note("暂无其他已保存的账号。添加一个示例账号后，可在这里切回。"))
                .child(style.button(
                    self.choose("switch-add", Intent::Add(target)),
                    I::Plus,
                    "添加另一个账号",
                    true,
                ));
        }
        card.child(style.divider())
            .child(style.note("退出登录或关闭工作台后，清除本次练习保存的账号。"))
    }

    fn tools(&self) -> Div {
        let style = self.style;
        let mut card = panel(style)
            .min_w_0()
            .p(px(18.))
            .gap(px(12.))
            .when(!self.compact, |d| d.flex_1())
            .child(
                row()
                    .gap(px(8.))
                    .child(glyph(I::KeyRound, 17.))
                    .child(style.title("同步到工具"))
                    .child(gap())
                    .child(badge("演练", style.info)),
            )
            .child(style.note("这里只演练同步，不改动本机配置。取消全部勾选后仅切换账号。"));
        let Some(selection) = &self.state.selection else {
            return card;
        };
        for item in selection.candidates() {
            let tool = item.tool;
            let selected = item.eligible() && item.selected;
            let line = row()
                .gap(px(9.))
                .w_full()
                .child(
                    row()
                        .size(px(17.))
                        .flex_shrink_0()
                        .justify_center()
                        .rounded(px(5.))
                        .border_1()
                        .border_color(rgb(if selected { style.accent } else { style.border }))
                        .when(selected, |d| {
                            d.bg(rgb(style.accent))
                                .child(glyph(I::Check, 13.).text_color(rgb(style.panel)))
                        }),
                )
                .child(
                    div()
                        .text_size(px(13.))
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .child(tool.title()),
                )
                .child(style.note(item.reason()).text_color(rgb(style.detail)));
            card = if item.eligible() {
                card.child(
                    self.action(
                        ("switch-tool", tool as usize),
                        Action::Toggle(self.state.revision, tool),
                    )
                    .role(Role::CheckBox)
                    .aria_label(format!("同步 {}，{}", tool.title(), item.reason()))
                    .aria_toggled(if selected {
                        Toggled::True
                    } else {
                        Toggled::False
                    })
                    .w_full()
                    .px(px(8.))
                    .py(px(9.))
                    .when(selected, |d| d.bg(rgb(style.soft)))
                    .child(line),
                )
            } else {
                card.child(line.px(px(8.)).py(px(9.)).text_color(rgb(style.muted)))
            };
        }
        card.child(style.divider())
            .child(style.note("勾选手填密钥的 Codex，可演练同步失败后如何查看结果。"))
    }

    fn result(&self, report: &Report) -> Div {
        let style = self.style;
        let attention = report.needs_attention();
        let title = self.desk.account.session.as_ref().map_or_else(
            || "账号已切换".to_owned(),
            |session| format!("已切换到「{}」", display_name(session)),
        );
        let mut card = panel(style).p(px(16.)).gap(px(8.)).child(
            row()
                .gap(px(8.))
                .flex_wrap()
                .child(glyph(I::CircleCheck, 16.).text_color(rgb(style.ok)))
                .child(style.title(title).min_w_0().truncate())
                .child(gap())
                .child(badge(
                    "上次演练结果",
                    if attention { style.warn } else { style.ok },
                )),
        );
        if report.items.is_empty() {
            card = card.child(style.note("未选择同步工具，所有示例配置保持不变。"));
        }
        for item in &report.items {
            card = card.child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(style.note(item.tool.title()).text_color(rgb(style.detail)))
                    .child(
                        style
                            .note(item.message())
                            .text_color(rgb(if item.configured() {
                                style.ok
                            } else {
                                style.warn
                            })),
                    ),
            );
        }
        let hint = report.restart_hint();
        if !hint.is_empty() {
            card = card.child(
                style
                    .note(format!("模拟状态 · {hint}"))
                    .text_color(rgb(style.warn)),
            );
        }
        card
    }
}
