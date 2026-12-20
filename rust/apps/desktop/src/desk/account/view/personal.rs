//! Profile and account security use the same typography, scroll owner and
//! action dispatch as the account overview, including the signed-in header.
use super::*;
use crate::desk::account::personal::{Action, Choice, Devices, Dialog, Form, State};

mod forms;
mod security;

struct View<'a, 'b> {
    desk: &'a Desk,
    cx: &'a Context<'b, Desk>,
    style: AccountTheme,
    state: &'a State,
    compact: bool,
}

impl Desk {
    pub(super) fn personal_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let state = &self.account.personal;
        let view = View {
            desk: self,
            cx,
            style,
            state,
            compact: width <= 760.,
        };
        if let Some(message) = state.loading {
            return panel(style).p(px(20.)).child(style.note(message));
        }
        let Some(profile) = self.account.profile() else {
            return panel(style)
                .p(px(20.))
                .gap(px(12.))
                .child(style.note("登录状态已失效，请重新登录。"))
                .child(view.button(
                    "personal-back",
                    Action::Back,
                    I::ChevronLeft,
                    "返回登录",
                    false,
                ));
        };
        if let Some(dialog) = state.dialog {
            return view.confirmation(dialog);
        }
        let (title, back, body) = match &state.form {
            Form::Display { input, reload, .. } => (
                "编辑资料",
                "账号概览",
                view.profile(profile, input, *reload),
            ),
            Form::Password(fields) => ("修改密码", "账号安全", view.password(fields)),
            Form::Security => ("账号安全", "账号概览", view.security()),
        };
        stack()
            .w_full()
            .gap(px(if view.compact { 9. } else { 14. }))
            .child(
                row()
                    .gap(px(12.))
                    .child(
                        view.action("personal-back", Action::Back)
                            .aria_label(back)
                            .h(px(30.))
                            .px(px(6.))
                            .text_size(px(13.))
                            .text_color(rgb(style.detail))
                            .child(glyph(I::ChevronLeft, 15.))
                            .child(back),
                    )
                    .child(style.title(title)),
            )
            .child(body)
    }
}

impl View<'_, '_> {
    fn action(&self, id: impl Into<ElementId>, action: Action) -> Stateful<Div> {
        self.desk.account_action(id, Do::Personal(action), self.cx)
    }

    fn button(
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

    fn card(&self) -> Div {
        panel(self.style)
            .w_full()
            .gap(px(if self.compact { 9. } else { 14. }))
            .p(px(if self.compact { 12. } else { 19. }))
            .text_size(px(13.))
            .line_height(px(19.))
    }

    fn confirmation(&self, dialog: Dialog) -> Div {
        let a = &self.desk.account;
        // Two rows may have the same browser and operating system. Show the
        // selected row's activity again before the user confirms removal.
        let mut activity = None;
        let (title, body, confirm, action) = match dialog {
            Dialog::Discard => {
                let message = match self.state.form {
                    Form::Password(_) => "放弃后将清空本次填写的密码，不会提交修改。",
                    _ => "显示名称还未保存，放弃后将丢失本次修改。",
                };
                (
                    "放弃本次修改？".to_owned(),
                    message,
                    "放弃修改",
                    Some(Action::Discard),
                )
            }
            Dialog::Remove(choice) => {
                let target = match &self.state.devices {
                    Devices::Ready(rows) if choice.generation == a.generation => match choice.index
                    {
                        Some(index) => rows.get(index).filter(|d| !d.current).map(|d| {
                            let detail = d.activity();
                            activity = (!detail.is_empty()).then_some(detail);
                            format!("下线「{}」？", d.kind)
                        }),
                        None => rows
                            .iter()
                            .any(|d| !d.current)
                            .then(|| "下线所有其他设备？".to_owned()),
                    },
                    _ => None,
                };
                if let Some(title) = target {
                    (
                        title,
                        "下线后，所选设备需要重新登录。本机保持登录。",
                        "确认下线",
                        Some(Action::Confirm(choice)),
                    )
                } else {
                    (
                        "设备列表已更新".to_owned(),
                        "请返回账号安全，重新选择要下线的设备。",
                        "确认下线",
                        None,
                    )
                }
            }
        };
        let confirm_id = if dialog == Dialog::Discard {
            "personal-discard"
        } else {
            "personal-confirm"
        };
        let keep = if dialog == Dialog::Discard {
            "继续编辑"
        } else {
            "取消"
        };
        let buttons = row()
            .gap(px(10.))
            .justify_end()
            .flex_wrap()
            .child(self.button("personal-keep", Action::Back, I::ChevronLeft, keep, false))
            .when_some(action, |d, action| {
                d.child(
                    self.button(confirm_id, action, I::X, confirm, false)
                        .text_color(rgb(self.style.bad)),
                )
            });
        stack().w_full().items_center().child(
            self.card()
                .max_w(px(470.))
                .id("personal-dialog")
                .role(Role::Dialog)
                .aria_label(title.clone())
                .tab_group()
                .child(self.style.title(title))
                .when_some(activity, |d, text| d.child(self.style.note(text)))
                .child(self.style.note(body).text_color(rgb(self.style.detail)))
                .child(buttons),
        )
    }
}
