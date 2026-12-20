use super::*;
use crate::desk::account::personal::{DISPLAY_NAME_MAX, trim_display_name};
use gpui_component::input::InputContentType;
use xingmang_account_service::personal::Problem;

impl View<'_, '_> {
    fn editor(&self, field: &Entity<InputState>, label: &'static str, password: bool) -> Div {
        let style = self.style;
        let editable = self.desk.account.editable();
        let mut input = Input::new(field)
            .aria_label(label)
            .appearance(false)
            .readonly(!editable)
            .tab_index(0);
        if password {
            input = input.mask_toggle().content_type(InputContentType::Password);
        }
        let input = Styled::h(input, px(36.))
            .px(px(10.))
            .w_full()
            .font_family(FONT)
            .text_size(px(14.))
            .rounded(px(8.))
            .text_color(rgb(style.text))
            .border_1()
            .border_color(rgb(style.border))
            .bg(rgb(if editable {
                style.pick(0xffffff, 0x13151a)
            } else {
                style.well
            }));
        let label = style
            .note(label)
            .text_color(rgb(style.detail))
            .font_weight(FontWeight::MEDIUM);
        if self.compact {
            row()
                .w_full()
                .gap(px(12.))
                .child(label.w(px(70.)).flex_shrink_0())
                .child(div().flex_1().min_w_0().child(input))
        } else {
            stack().w_full().gap(px(6.)).child(label).child(input)
        }
    }

    fn readonly(&self, label: &'static str, value: &str, hint: &'static str) -> Div {
        let style = self.style;
        stack()
            .w_full()
            .min_w_0()
            .gap(px(4.))
            .child(
                row()
                    .gap(px(12.))
                    .child(style.note(label).w(px(70.)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .font_weight(FontWeight::MEDIUM)
                            .child(value.to_owned()),
                    ),
            )
            .child(style.note(hint))
    }

    fn form_actions(&self, button: Stateful<Div>) -> Div {
        let a = &self.desk.account;
        row()
            .gap(px(8.))
            .flex_wrap()
            .justify_end()
            .when(!a.online && !a.editable(), |d| {
                d.child(self.button(
                    "personal-fill",
                    Action::FillExample,
                    I::RefreshCw,
                    "填入示例",
                    false,
                ))
            })
            .child(self.button("personal-cancel", Action::Back, I::X, "取消", false))
            .child(button)
    }

    pub(super) fn profile(
        &self,
        profile: &Profile,
        input: &Entity<InputState>,
        reload: Option<Problem>,
    ) -> Div {
        let style = self.style;
        let a = &self.desk.account;
        let name = input.read(self.cx).value();
        let draft = trim_display_name(&name);
        let shown = if draft.is_empty() {
            a.session
                .as_ref()
                .and_then(Session::display_name)
                .unwrap_or(&profile.name)
        } else {
            draft
        };
        let initial = shown.chars().next().unwrap_or('星').to_string();
        let identity = row()
            .gap(px(12.))
            .child(
                row()
                    .size(px(42.))
                    .flex_shrink_0()
                    .justify_center()
                    .rounded_full()
                    .bg(rgb(style.soft))
                    .text_color(rgb(style.accent))
                    .text_size(px(19.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(initial),
            )
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(style.title(shown.to_owned()).truncate())
                    .child(style.note("修改显示名称不会更换登录账号。")),
            );
        let mut card = self
            .card()
            .max_w(px(600.))
            .when(!self.compact, |d| d.child(identity).child(style.divider()));
        if let Some(reason) = reload {
            card = card
                .child(style.note(reason.message()).text_color(rgb(style.warn)))
                .child(self.button(
                    "personal-reload",
                    Action::ReloadProfile,
                    I::RefreshCw,
                    "重新读取资料",
                    true,
                ));
        } else {
            let username_hint = if a.realm == Realm::Legacy {
                "历史账号使用邮箱登录。"
            } else {
                "用户名用于登录，暂不支持修改。"
            };
            let valid = self.state.form.name(self.cx).is_ok();
            let label = if a.online { "保存" } else { "练习保存" };
            let button = if valid {
                self.button("personal-save", Action::SaveName, I::Check, label, true)
            } else {
                style.button(
                    row()
                        .id("personal-save")
                        .role(Role::Button)
                        .aria_label(label)
                        .opacity(0.46),
                    I::Check,
                    label,
                    true,
                )
            };
            card = card
                .child(self.editor(input, "显示名称", false))
                .child(
                    row()
                        .gap(px(10.))
                        .child(style.note(if a.editable() {
                            "最多 20 个字"
                        } else {
                            "点击「填入示例」练习修改"
                        }))
                        .child(gap())
                        .child(style.note(format!(
                            "{} / {DISPLAY_NAME_MAX}",
                            draft.encode_utf16().count()
                        ))),
                )
                .child(style.divider())
                .child(self.readonly("用户名", &profile.name, username_hint))
                .child(
                    self.readonly(
                        "邮箱",
                        profile
                            .email
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .unwrap_or("—"),
                        "用于找回密码和接收通知。",
                    ),
                )
                .child(self.form_actions(button));
        }
        stack().w_full().items_center().child(
            card.id("personal-profile-form")
                .role(Role::Dialog)
                .aria_label("编辑资料")
                .tab_group(),
        )
    }

    pub(super) fn password(&self, fields: &[Entity<InputState>; 3]) -> Div {
        let a = &self.desk.account;
        let hint = if a.realm == Realm::Xingmang {
            "新密码须为 8 至 20 位。修改后本机保持登录，其他设备需要重新登录。"
        } else {
            "新密码须为 6 至 256 位。修改后请用新密码重新登录历史账号。"
        };
        let label = if a.online {
            "确认修改"
        } else {
            "练习修改"
        };
        let card = self
            .card()
            .max_w(px(560.))
            .child(self.style.note(hint).text_color(rgb(self.style.detail)))
            .when(!a.editable() && !self.compact, |d| {
                d.child(
                    self.style
                        .note("点击「填入示例」练习修改，不会更改真实密码。"),
                )
            })
            .child(self.editor(&fields[0], "原密码", true))
            .child(self.editor(&fields[1], "新密码", true))
            .child(self.editor(&fields[2], "确认新密码", true))
            .child(self.form_actions(self.button(
                "personal-change",
                Action::ChangePassword,
                I::Check,
                label,
                true,
            )));
        stack().w_full().items_center().child(
            card.id("personal-password-form")
                .role(Role::Dialog)
                .aria_label("修改密码")
                .tab_group(),
        )
    }
}
