//! Signed-out dialogs share one presentation layer. Login, registration,
//! consent and document actions still go through the account controller.
use super::*;

mod field;
use field::{Field, FormField};

#[derive(Clone, Copy)]
struct Style(bool);

impl Style {
    fn pick(self, light: u32, dark: u32) -> u32 {
        if self.0 { light } else { dark }
    }

    fn text(self) -> u32 {
        self.pick(0x0d1f3a, 0xecedf0)
    }

    fn detail(self) -> u32 {
        self.pick(0x46566e, 0xa9afba)
    }

    fn muted(self) -> u32 {
        self.pick(0x5c6a80, 0x989fab)
    }

    fn accent(self) -> u32 {
        self.pick(0x7f5a1c, 0xeacf98)
    }

    fn focus(self) -> u32 {
        self.pick(0x2d4c80, 0xe3c285)
    }

    fn border(self) -> u32 {
        self.pick(0x7c8695, 0x717278)
    }

    fn surface(self) -> u32 {
        self.pick(0xffffff, 0x1a1c22)
    }

    fn ring(self) -> Vec<BoxShadow> {
        vec![BoxShadow {
            color: rgba(self.pick(0x2d4c8038, 0xe3c28555)).into(),
            offset: point(px(0.), px(0.)),
            blur_radius: px(0.),
            spread_radius: px(3.),
            inset: false,
        }]
    }

    fn hint(self, message: &'static str) -> Div {
        div()
            .text_color(rgb(self.detail()))
            .text_size(px(12.))
            .line_height(px(20.))
            .child(message)
    }

    fn message(self, message: &'static str) -> Div {
        let info = message.starts_with("已请求验证码")
            || message.starts_with("离线练习")
            || message.starts_with("已退出");
        self.hint(message)
            .w_full()
            .px(px(12.))
            .py(px(9.))
            .rounded(px(10.))
            .text_size(px(13.))
            .bg(rgba(if info {
                self.pick(0x2d4c8017, 0x8fb4e81f)
            } else {
                self.pick(0xc2343415, 0xff7a7a1f)
            }))
            .text_color(rgb(if info {
                self.pick(0x2a4878, 0xaec6ee)
            } else {
                self.pick(0x9f2424, 0xff9e9e)
            }))
    }

    fn dialog(self, width: f32) -> Div {
        stack()
            .flex_shrink_0()
            .w(px(width))
            .px(px(19.))
            .pt(px(19.))
            .pb(px(15.))
            .gap(px(18.))
            .rounded(px(10.))
            .border_1()
            .border_color(rgba(self.pick(0x0d1f3a1a, 0xffffff1a)))
            .bg(rgb(self.surface()))
            .shadow(vec![
                BoxShadow::new(
                    px(0.),
                    px(18.),
                    rgba(self.pick(0x0d1f3a2e, 0x00000080)).into(),
                )
                .blur_radius(px(50.)),
            ])
            .text_color(rgb(self.text()))
            .text_size(px(13.))
            .line_height(px(20.))
    }

    fn link(self, button: Stateful<Div>, label: &'static str) -> Stateful<Div> {
        button
            .text_color(rgb(self.accent()))
            .font_weight(FontWeight::MEDIUM)
            .hover(|d| d.underline())
            .child(label)
    }

    fn primary(self, button: Stateful<Div>, label: &'static str) -> Stateful<Div> {
        button
            .h(px(40.))
            .rounded(px(6.))
            .justify_center()
            .text_size(px(14.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(self.pick(0xffffff, 0x17130b)))
            .bg(linear_gradient(
                180.,
                linear_color_stop(rgb(self.pick(0x203d69, 0xf0d7a1)), 0.),
                linear_color_stop(rgb(self.pick(0x0d1f3a, 0xd8b06a)), 1.),
            ))
            .shadow(vec![
                BoxShadow::new(
                    px(0.),
                    px(1.),
                    rgba(self.pick(0x0d1f3a40, 0x00000066)).into(),
                )
                .blur_radius(px(2.)),
                BoxShadow::new(
                    px(0.),
                    px(4.),
                    rgba(self.pick(0x0d1f3a2e, 0xe3c28538)).into(),
                )
                .blur_radius(px(12.)),
            ])
            .child(label)
    }

    fn secondary(self, button: Stateful<Div>, label: &'static str) -> Stateful<Div> {
        button
            .h(px(34.))
            .px(px(13.))
            .rounded(px(6.))
            .border_1()
            .border_color(rgb(self.border()))
            .justify_center()
            .text_color(rgb(self.text()))
            .child(label)
    }
}

impl Desk {
    pub(in crate::desk) fn focus_auth_input(&self, w: &mut Window, cx: &mut Context<Self>) {
        let a = &self.account;
        if !a.editable() || a.busy || a.ask || self.nav.page() != Page::Account {
            return;
        }
        let field = match a.page {
            Screen::Login => &a.fields.login,
            Screen::Register if a.policy.is_some_and(|p| p.check().is_ok()) => &a.fields.email,
            Screen::Factor => &a.fields.factor,
            Screen::Recovery => return self.focus_recovery_input(w, cx),
            _ => return,
        };
        field.update(cx, |f, c| f.focus(w, c));
    }

    pub(super) fn auth_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = Style(self.light);
        let (title, max_width) = match a.page {
            Screen::Legal(Legal::Terms) => ("用户协议", 640.),
            Screen::Legal(Legal::Privacy) => ("隐私政策", 640.),
            Screen::Register if a.ask => ("注册前请阅读并同意", 420.),
            Screen::Login if a.ask => ("登录前请阅读并同意", 420.),
            Screen::Login if a.realm == Realm::Legacy => ("登录历史账号", 460.),
            Screen::Login => ("登录星芒账号", 460.),
            Screen::Register => ("注册星芒账号", 460.),
            Screen::Factor => ("两步验证", 460.),
            Screen::Personal | Screen::Switcher => unreachable!(),
            Screen::Wallet
            | Screen::Invite
            | Screen::Keys
            | Screen::Recovery
            | Screen::Profile
            | Screen::Billing => unreachable!(),
        };
        let dialog = style
            .dialog(width.min(max_width))
            .child(self.auth_title(title, cx))
            .when_some(a.notice, |d, n| d.child(style.message(n)));
        let dialog = match a.page {
            Screen::Legal(_) => self.legal_page(dialog, cx),
            _ if a.ask => self.confirm_agreement(dialog, cx),
            Screen::Login => self.login_form(dialog, cx),
            Screen::Register => self.registration_form(dialog, cx),
            Screen::Factor => self.factor_form(dialog, cx),
            Screen::Personal | Screen::Switcher => unreachable!(),
            Screen::Wallet
            | Screen::Invite
            | Screen::Keys
            | Screen::Recovery
            | Screen::Profile
            | Screen::Billing => unreachable!(),
        };
        stack().w_full().items_center().child(
            dialog
                .id("account-dialog")
                .tab_group()
                .role(Role::Dialog)
                .aria_label(title),
        )
    }

    pub(super) fn auth_button(
        &self,
        id: &'static str,
        action: Do,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let style = Style(self.light);
        let busy = self.account.busy;
        let activate = move |s: &mut Desk, w: &mut Window, c: &mut Context<Desk>| {
            let prior = w.focused(c);
            s.account_do(action, w, c);
            if action == Do::Agree {
                if let Some(handle) = prior {
                    w.focus(&handle, c);
                }
            } else if matches!(
                action,
                Do::OpenLogin | Do::OpenRegister | Do::Return | Do::Decline
            ) {
                s.focus_auth_input(w, c);
            }
        };
        let row = row();
        #[cfg(feature = "ui-tests")]
        let row = crate::desk::checks::tracked(row, id.into());
        row.id(id)
            .role(Role::Button)
            .flex_shrink_0()
            .rounded(px(4.))
            .when(busy, |d| d.opacity(0.55))
            .when(!busy, |d| {
                d.cursor_pointer()
                    .tab_index(0)
                    .focus_visible(|d| d.shadow(style.ring()))
                    .active(|d| d.opacity(0.8))
                    .on_key_down(cx.listener(move |s, e: &KeyDownEvent, w, c| {
                        if e.keystroke.modifiers == Modifiers::default()
                            && matches!(e.keystroke.key.as_str(), "enter" | "space")
                        {
                            activate(s, w, c);
                            c.stop_propagation();
                        }
                    }))
                    .on_click(cx.listener(move |s, _, w, c| activate(s, w, c)))
            })
    }

    fn auth_title(&self, title: &'static str, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = Style(self.light);
        let header = row()
            .h(px(30.))
            .child(heading(title).text_size(px(17.)).line_height(px(24.)))
            .child(gap());
        let close = match a.page {
            Screen::Legal(_) => self.auth_button("account-return", Do::Return, cx),
            _ if a.ask => self.auth_button("account-cancel-consent", Do::Decline, cx),
            Screen::Factor => self.auth_button("account-open-login", Do::OpenLogin, cx),
            _ if self.entry == Entry::Auth => {
                if a.busy {
                    row().id("account-close").opacity(0.55)
                } else {
                    interactive("account-close", |s, w, c| s.return_to_welcome(w, c), cx)
                        .focus_visible(|d| d.shadow(style.ring()))
                }
            }
            _ => return header,
        };
        header.child(
            close
                .aria_label(match a.page {
                    Screen::Legal(_) => "返回",
                    _ if a.ask => "取消",
                    Screen::Factor => "返回登录",
                    _ => "返回欢迎页",
                })
                .size(px(24.))
                .justify_center()
                .text_color(rgb(style.muted()))
                .child(glyph(I::X, 16.)),
        )
    }

    fn auth_field(&self, kind: Field) -> FormField {
        FormField::new(&self.account, kind, Style(self.light), &self.focus)
    }

    pub(super) fn submit_auth(
        &self,
        id: &'static str,
        action: Do,
        label: &'static str,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let style = Style(self.light);
        style
            .primary(self.auth_button(id, action, cx), label)
            .w_full()
            .when(!self.account.busy, |d| {
                d.hover(|d| d.bg(rgb(style.pick(0x264879, 0xf1d79f))))
            })
    }

    fn auth_alt(
        &self,
        hint: &'static str,
        id: &'static str,
        action: Do,
        label: &'static str,
        cx: &Context<Self>,
    ) -> Div {
        let style = Style(self.light);
        row()
            .justify_center()
            .text_color(rgb(style.muted()))
            .child(hint)
            .child(style.link(self.auth_button(id, action, cx), label))
    }

    fn login_form(&self, dialog: Div, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let hint = if a.online {
            "登录仅本次有效，关闭软件后需重新登录。"
        } else {
            "离线预览使用示例账号，不会提交登录信息。"
        };
        let fields = stack()
            .gap(px(14.))
            .child(self.auth_field(Field::Login))
            .child(self.auth_field(Field::Password))
            .child(
                row()
                    .w_full()
                    .gap(px(8.))
                    .justify_between()
                    .flex_wrap()
                    .child(Style(self.light).hint(hint))
                    .child(Style(self.light).link(
                        self.auth_button(
                            "account-open-recovery",
                            Do::Recovery(crate::desk::account::recovery::Action::Open),
                            cx,
                        ),
                        "忘记密码？",
                    )),
            )
            .child(self.agreement_links(true, cx));
        let footer = stack()
            .gap(px(12.))
            .child(self.submit_auth(
                "account-login",
                Do::Login,
                if a.busy {
                    "正在登录…"
                } else if a.online {
                    "登录"
                } else {
                    "练习登录"
                },
                cx,
            ))
            .when(a.realm.supports_registration(), |d| {
                d.child(self.auth_alt(
                    "没有账号？",
                    "account-open-register",
                    Do::OpenRegister,
                    "注册新账号",
                    cx,
                ))
            });
        dialog.child(fields).child(footer)
    }

    fn registration_form(&self, dialog: Div, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = Style(self.light);
        let login = self.auth_alt(
            "已有账号？",
            "account-open-login",
            Do::OpenLogin,
            "前往登录",
            cx,
        );
        let Some(policy) = a.policy.filter(|p| p.check().is_ok()) else {
            let reason = a
                .policy
                .and_then(|p| p.check().err())
                .map(|e| e.message())
                .unwrap_or(if a.busy {
                    "正在准备注册…"
                } else {
                    "暂未取得注册要求，请重新读取。"
                });
            return dialog
                .when(a.notice.is_none(), |d| d.child(style.hint(reason)))
                .when(!a.busy, |d| {
                    d.child(self.submit_auth(
                        "account-reload-policy",
                        Do::ReloadPolicy,
                        "重新读取",
                        cx,
                    ))
                })
                .child(login);
        };
        let mut email = self.auth_field(Field::Email);
        if policy.email_verification {
            let left = a.countdown();
            let send = if left == 0 {
                self.auth_button("account-send-code", Do::SendCode, cx)
                    .child("获取验证码")
            } else {
                row()
                    .id("account-cooldown")
                    .opacity(0.65)
                    .child(format!("{left} 秒后重发"))
            };
            email = email.addon(
                send.h(px(26.))
                    .px(px(10.))
                    .rounded(px(5.))
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(style.accent()))
                    .bg(rgba(style.pick(0xd4a35529, 0xe3c2851f))),
            );
        }
        let fields = stack()
            .gap(px(14.))
            .when(!a.online, |d| {
                d.child(style.hint("离线练习不会发送邮件或创建真实账号。"))
            })
            .child(email)
            .when(policy.email_verification, |d| {
                d.child(self.auth_field(Field::Code))
            })
            .child(self.auth_field(Field::Username))
            .child(self.auth_field(Field::Password))
            .child(self.auth_field(Field::Invite))
            .child(self.agreement_links(true, cx));
        dialog.child(fields).child(
            stack()
                .gap(px(12.))
                .child(self.submit_auth(
                    "account-register",
                    Do::Register,
                    if a.busy {
                        "处理中…"
                    } else if a.online {
                        "注册并登录"
                    } else {
                        "完成注册练习"
                    },
                    cx,
                ))
                .child(login),
        )
    }

    fn factor_form(&self, dialog: Div, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let hint = match (a.online, a.backup) {
            (false, true) => "离线预览使用示例备用码，无需填写真实信息。",
            (false, false) => "离线预览使用示例验证码，验证后可查看示例资料。",
            (true, true) => "请输入一个未使用过的备用码。",
            (true, false) => "请打开手机验证器，输入星芒账号对应的 6 位数字。",
        };
        dialog
            .child(
                stack()
                    .gap(px(14.))
                    .child(
                        Style(self.light)
                            .hint(hint)
                            .text_size(px(13.5))
                            .line_height(px(23.)),
                    )
                    .child(self.auth_field(if a.backup {
                        Field::Backup
                    } else {
                        Field::Factor
                    })),
            )
            .child(
                stack()
                    .gap(px(12.))
                    .child(self.submit_auth(
                        "account-verify",
                        Do::Verify,
                        if a.busy {
                            "正在登录…"
                        } else if a.online {
                            "登录"
                        } else {
                            "练习验证"
                        },
                        cx,
                    ))
                    .child(self.auth_alt(
                        "",
                        "account-backup",
                        Do::Backup,
                        if a.backup {
                            "用验证器里的数字"
                        } else {
                            "手机不在身边？用备用码登录"
                        },
                        cx,
                    )),
            )
    }

    pub(super) fn agreement_links(&self, checkbox: bool, cx: &Context<Self>) -> Div {
        let agreed = self.account.agreed;
        let style = Style(self.light);
        row()
            .flex_wrap()
            .gap(px(2.))
            .text_color(rgb(style.detail()))
            .when(checkbox, |d| {
                d.child(
                    self.auth_button("account-agree", Do::Agree, cx)
                        .role(Role::CheckBox)
                        .aria_toggled(if agreed {
                            Toggled::True
                        } else {
                            Toggled::False
                        })
                        .aria_label("我已阅读并同意用户协议和隐私政策")
                        .gap(px(8.))
                        .mr(px(2.))
                        .child(
                            row()
                                .size(px(16.))
                                .rounded(px(4.))
                                .border_1()
                                .border_color(rgb(style.border()))
                                .justify_center()
                                .when(agreed, |d| {
                                    let fill = rgb(style.pick(0x0d1f3a, 0xe3c285));
                                    d.border_color(fill).bg(fill).child(
                                        glyph(I::Check, 13.)
                                            .text_color(rgb(style.pick(0xffffff, 0x17130b))),
                                    )
                                }),
                        )
                        .child("我已阅读并同意"),
                )
            })
            .child(style.link(
                self.auth_button("account-terms", Do::Legal(Legal::Terms), cx),
                "《用户协议》",
            ))
            .child("和")
            .child(style.link(
                self.auth_button("account-privacy", Do::Legal(Legal::Privacy), cx),
                "《隐私政策》",
            ))
    }

    fn confirm_agreement(&self, dialog: Div, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = Style(self.light);
        let label = match (a.online, a.page) {
            (true, Screen::Register) => "同意并注册",
            (true, _) => "同意并登录",
            _ => "同意并继续练习",
        };
        dialog.child(self.agreement_links(false, cx)).child(
            row()
                .gap(px(10.))
                .justify_end()
                .child(
                    style.secondary(self.auth_button("account-decline", Do::Decline, cx), "取消"),
                )
                .child(
                    style
                        .primary(self.auth_button("account-confirm", Do::Confirm, cx), label)
                        .px(px(16.))
                        .h(px(34.)),
                ),
        )
    }

    fn legal_page(&self, dialog: Div, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = Style(self.light);
        let page = a.doc_page;
        let count = a.document.len();
        let Some(text) = a.document.get(page) else {
            return dialog
                .when(a.notice.is_none(), |d| {
                    d.child(style.hint(if a.busy {
                        "正在读取正文…"
                    } else {
                        "暂时无法显示正文。"
                    }))
                })
                .when(!a.busy, |d| {
                    d.child(self.submit_auth("account-retry-doc", Do::RetryDoc, "重新读取", cx))
                });
        };
        dialog
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .min_h(px(180.))
                    .text_size(px(14.))
                    .line_height(px(24.5))
                    .text_color(rgb(style.detail()))
                    .child(text.clone()),
            )
            .child(
                row()
                    .gap(px(10.))
                    .when(count > 1, |d| {
                        d.child(
                            small(format!("第 {} 页 / 共 {count} 页", page + 1))
                                .text_color(rgb(style.muted())),
                        )
                    })
                    .child(gap())
                    .when(page > 0, |d| {
                        d.child(style.secondary(
                            self.auth_button("account-doc-prev", Do::DocPage(page - 1), cx),
                            "上一页",
                        ))
                    })
                    .when(page + 1 < count, |d| {
                        d.child(style.secondary(
                            self.auth_button("account-doc-next", Do::DocPage(page + 1), cx),
                            "下一页",
                        ))
                    })
                    .child(
                        style
                            .primary(
                                self.auth_button("account-return-bottom", Do::Return, cx),
                                "返回",
                            )
                            .h(px(34.))
                            .px(px(16.)),
                    ),
            )
    }
}
