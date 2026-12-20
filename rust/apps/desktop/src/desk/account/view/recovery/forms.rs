use super::*;
use crate::desk::account::recovery::{LEGACY_WEBSITE, legacy_website};

fn fields() -> Div {
    stack().min_w_0().w_full().gap(px(12.))
}

impl Desk {
    pub(super) fn recovery_exit(&self, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let warning = if self.account.online {
            "原密码已失效。放弃后，软件会清除本次临时密码。如果还没保存，您可能需要重新找回密码。"
        } else {
            "放弃后将清除本次练习的临时密码和填写内容。"
        };
        fields()
            .child(style.note(warning))
            .child(self.recovery_submit("recovery-keep", Action::Back, "继续找回", cx))
            .child(
                row().justify_center().child(
                    self.recovery_link("recovery-discard", Action::Discard, "放弃并返回登录", cx)
                        .text_color(rgb(style.bad)),
                ),
            )
    }

    pub(super) fn recovery_website(&self, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let form = fields()
            .child(style.note("请在历史账号官网选择「忘记密码」，按网站提示找回。"))
            .child(style.title(LEGACY_WEBSITE));
        if legacy_website(self.account.realm, self.account.online).is_some() {
            form.child(self.recovery_submit(
                "recovery-website",
                Action::VisitLegacy,
                "前往历史账号官网",
                cx,
            ))
            .child(row().justify_center().child(self.recovery_link(
                "recovery-back",
                Action::Back,
                "返回登录",
                cx,
            )))
        } else {
            form.child(self.recovery_submit("recovery-back", Action::Back, "返回登录", cx))
        }
    }

    pub(super) fn recovery_mail(&self, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let a = &self.account;
        let remaining = a.recovery_countdown();
        let form = fields()
            .child(style.note("请输入注册时绑定的邮箱。收到重置邮件后，请回到这里继续。"))
            .child(Field::new(
                self,
                "注册邮箱",
                &a.recovery.email,
                SAMPLE_EMAIL,
            ));
        if remaining > 0 {
            form.child(style.note(format!("{remaining} 秒后可重新发送")))
        } else {
            let label = if a.online {
                "发送重置邮件"
            } else {
                "练习发送重置邮件"
            };
            form.child(self.recovery_submit("recovery-send", Action::Send, label, cx))
        }
    }

    pub(super) fn recovery_code(&self, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let a = &self.account;
        let remaining = a.recovery_countdown();
        let mut actions = row()
            .w_full()
            .gap(px(8.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(a.recovery.address().to_owned()),
            )
            .child(self.recovery_link("recovery-edit-email", Action::EditEmail, "更换邮箱", cx));
        actions = if remaining > 0 {
            actions.child(style.note(format!("{remaining} 秒后重发")))
        } else {
            actions.child(self.recovery_link("recovery-resend", Action::Send, "重新发送", cx))
        };
        let mut form = fields().child(actions);
        if a.online {
            form = form
                .child(style.note(
                    "如果此邮箱已注册，通常几分钟内会收到重置邮件。未收到时请检查垃圾邮件。",
                ));
        }
        form.child(Field::new(
            self,
            "邮件中的重置码或完整链接",
            &a.recovery.token,
            "••••••••••••",
        ))
        .child(style.note("验证成功后，临时密码会取代原密码。"))
        .child(self.recovery_submit(
            "recovery-reset",
            Action::Reset,
            if a.online {
                "验证并重置密码"
            } else {
                "练习验证"
            },
            cx,
        ))
    }

    pub(super) fn recovery_password(&self, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = AccountTheme::new(self.light);
        fields()
            .child(
                style.note(
                    "请设置 8 至 20 位新密码。若账号开启了两步验证，还需验证后才能完成设置。",
                ),
            )
            .child(Field::new(self, "新密码", &a.recovery.password, "•••••••••••").password())
            .child(Field::new(self, "确认新密码", &a.recovery.confirm, "•••••••••••").password())
            .child(self.agreement_links(true, cx))
            .child(self.recovery_submit(
                "recovery-choose",
                Action::Choose,
                if a.online {
                    "设置并登录"
                } else {
                    "练习设置并登录"
                },
                cx,
            ))
            .child(row().justify_center().child(self.recovery_link(
                "recovery-use-temporary",
                Action::UseTemporary,
                "暂不设置，使用临时密码",
                cx,
            )))
    }

    pub(super) fn recovery_temporary(&self, signed_in: bool, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = AccountTheme::new(self.light);
        let mut value = row()
            .w_full()
            .h(px(36.))
            .min_w_0()
            .rounded(px(8.))
            .border_1()
            .border_color(rgb(style.border))
            .bg(rgb(style.well));
        let revealed = a.recovery.display.is_some();
        value = if let Some(display) = &a.recovery.display {
            let editor = Input::new(display)
                .aria_label("临时密码")
                .readonly(true)
                .appearance(false)
                .tab_index(0);
            value.child(
                Styled::h(editor, px(34.))
                    .w_full()
                    .px(px(10.))
                    .font_family(FONT)
                    .text_size(px(14.))
                    .text_color(rgb(style.text)),
            )
        } else {
            value.child(div().px(px(10.)).child("••••••••••••"))
        };
        let controls = row()
            .w_full()
            .gap(px(14.))
            .child(style.note("临时密码"))
            .child(gap())
            .child(self.recovery_link(
                "recovery-reveal",
                Action::Reveal,
                if revealed {
                    "隐藏密码"
                } else {
                    "显示密码"
                },
                cx,
            ))
            .child(self.recovery_link("recovery-copy", Action::Copy, "选中后手动复制", cx));
        let form = fields()
            .child(controls)
            .child(value)
            .child(style.note("请妥善保存临时密码，登录后及时修改。"));
        if signed_in {
            form.child(self.recovery_submit(
                "recovery-continue",
                Action::Continue,
                "继续使用当前登录",
                cx,
            ))
        } else {
            let label = if a.online {
                "用临时密码登录"
            } else {
                "练习用临时密码登录"
            };
            form.child(self.agreement_links(true, cx))
                .child(self.recovery_submit(
                    "recovery-login-temporary",
                    Action::LoginTemporary,
                    label,
                    cx,
                ))
        }
    }

    pub(super) fn recovery_factor(&self, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = AccountTheme::new(self.light);
        let (label, hint, toggle) = if a.recovery.backup {
            ("备用码", "请输入一个未使用过的备用码。", "改用验证器")
        } else {
            (
                "验证码",
                "请输入验证器中星芒账号对应的 6 位数字。",
                "改用备用码",
            )
        };
        fields()
            .child(style.note(hint))
            .child(Field::new(self, label, &a.recovery.factor, "••••••"))
            .child(self.recovery_submit(
                "recovery-verify",
                Action::Verify,
                if a.online {
                    "验证并继续"
                } else {
                    "练习验证"
                },
                cx,
            ))
            .child(row().justify_center().child(self.recovery_link(
                "recovery-backup",
                Action::Backup,
                toggle,
                cx,
            )))
    }
}
