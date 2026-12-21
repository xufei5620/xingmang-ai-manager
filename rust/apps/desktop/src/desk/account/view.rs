//! Native views only. The controller owns credentials and all account transitions.
use super::*;

mod auth;
mod keys;
mod personal;
mod recovery;
mod theme;
pub(super) use theme::AccountTheme;

pub(super) fn panel(style: AccountTheme) -> Div {
    stack()
        .min_w_0()
        .rounded(px(13.))
        .border_1()
        .border_color(rgb(style.line))
        .bg(rgb(style.panel))
        .text_color(rgb(style.text))
        .shadow(vec![
            BoxShadow::new(
                px(0.),
                px(1.),
                rgba(style.pick(0x0d1f3a0a, 0x00000047)).into(),
            )
            .blur_radius(px(2.)),
            BoxShadow::new(
                px(0.),
                px(8.),
                rgba(style.pick(0x3c2d0f0e, 0x00000036)).into(),
            )
            .blur_radius(px(18.))
            .spread_radius(px(-8.)),
        ])
}

impl Desk {
    pub(in crate::desk) fn account_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let content = match a.page {
            Screen::Recovery => return self.recovery_page(width, cx),
            Screen::Profile => self.profile_page(width, cx),
            Screen::Billing => self.billing_page(width, cx),
            Screen::Wallet => self.wallet_page(width, cx),
            Screen::Invite => self.invite_page(width, cx),
            Screen::Keys => self.keys_page(width, cx),
            Screen::Personal => self.personal_page(width, cx),
            Screen::Switcher => self.switch_view(width, cx),
            _ => return self.auth_page(width, cx),
        };
        let realm = match a.realm {
            Realm::Xingmang => "星芒账号",
            Realm::Legacy => "历史账号",
        };
        let style = AccountTheme::new(self.light);
        let profile = a.profile();
        let name = profile.map_or("个人中心", |p| {
            a.session
                .as_ref()
                .and_then(Session::display_name)
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(&p.name)
        });
        let initial = name.chars().next().unwrap_or('星').to_string();
        let subtitle = match profile.and_then(|p| p.email.as_deref()) {
            Some(email) if !email.is_empty() => format!("{email}  ·  {realm}"),
            _ => realm.to_owned(),
        };
        let header = row()
            .gap(px(14.))
            .h(px(48.))
            .child(
                row()
                    .size(px(48.))
                    .flex_shrink_0()
                    .justify_center()
                    .rounded_full()
                    .bg(rgb(style.soft))
                    .text_color(rgb(style.accent))
                    .text_size(px(21.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(initial),
            )
            .child(
                stack()
                    .min_w_0()
                    .flex_1()
                    .gap(px(2.))
                    .child(
                        heading(name.to_owned())
                            .text_size(px(21.))
                            .line_height(px(27.))
                            .truncate(),
                    )
                    .child(
                        style
                            .note(subtitle)
                            .text_size(px(13.5))
                            .text_color(rgb(style.detail))
                            .truncate(),
                    ),
            )
            .when(a.busy, |d| d.child(style.note("处理中…")))
            .child(if a.online {
                badge("联网 · 仅本次运行", style.accent)
            } else {
                badge("离线练习 · 仅示例", style.info)
            });
        stack()
            .gap(px(14.))
            .text_color(rgb(style.text))
            .child(header)
            .when_some(a.notice, |d, message| {
                d.child(
                    style
                        .note(message)
                        .w_full()
                        .px(px(14.))
                        .py(px(9.))
                        .rounded(px(8.))
                        .line_height(px(20.))
                        .bg(rgb(style.soft))
                        .text_color(rgb(style.accent)),
                )
            })
            .child(content)
    }

    pub(super) fn account_action(
        &self,
        id: impl Into<ElementId>,
        action: Do,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        if self.account.busy
            || (self.account.billing.loading()
                && !matches!(action, Do::Billing(billing::Action::Back) | Do::Logout))
        {
            return row()
                .id(id)
                .gap(px(8.))
                .rounded(px(8.))
                .flex_shrink_0()
                .opacity(0.55);
        }
        let style = AccountTheme::new(self.light);
        let quiet = matches!(
            action,
            Do::Billing(billing::Action::Detail(_) | billing::Action::Page(_)) | Do::CopyRequest
        );
        bare_action(id, move |s, w, c| s.account_do(action, w, c), cx)
            .role(Role::Button)
            .text_color(rgb(style.text))
            .hover(|d| {
                if quiet {
                    d.bg(rgb(style.well))
                } else {
                    d.opacity(0.82)
                }
            })
            .active(|d| d.opacity(0.68))
            .focus_visible(|d| {
                d.shadow(vec![BoxShadow {
                    color: rgb(style.pick(0x2d4c80, 0xe3c285)).into(),
                    offset: point(px(0.), px(0.)),
                    blur_radius: px(0.),
                    spread_radius: px(2.),
                    inset: false,
                }])
            })
    }

    fn profile_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        let style = AccountTheme::new(self.light);
        let button_width = px(if width >= 850. { 130. } else { 106. });
        let header = row()
            .flex_wrap()
            .pt(px(8.))
            .gap(px(10.))
            .child(style.title("账号概览"))
            .child(gap())
            .child(
                style
                    .button(
                        self.account_action(
                            "account-keys",
                            Do::Keys(super::keys::Action::Open),
                            cx,
                        ),
                        I::KeyRound,
                        "密钥管理",
                        false,
                    )
                    .min_w(button_width),
            )
            .child(
                style
                    .button(
                        self.account_action(
                            "account-usage",
                            Do::Billing(billing::Action::Open),
                            cx,
                        ),
                        I::ChartColumn,
                        "用量账单",
                        true,
                    )
                    .min_w(button_width),
            )
            .child(
                style
                    .button(
                        self.account_action("account-wallet", Do::Wallet, cx),
                        I::CreditCard,
                        "充值与订单",
                        false,
                    )
                    .min_w(button_width),
            )
            .child(
                style
                    .button(
                        self.account_action("account-invite", Do::Invite(invite::Action::Open), cx),
                        I::Gift,
                        "邀请好友",
                        false,
                    )
                    .min_w(button_width),
            )
            .child(
                style
                    .button(
                        self.account_action("account-refresh", Do::Refresh, cx),
                        I::RefreshCw,
                        "刷新资料",
                        false,
                    )
                    .min_w(button_width),
            )
            .child(
                style
                    .button(
                        self.account_action("account-logout", Do::Logout, cx),
                        I::LogOut,
                        "退出登录",
                        false,
                    )
                    .min_w(button_width)
                    .text_color(rgb(style.bad)),
            );
        let root = stack().w_full().gap(px(14.)).child(header);
        let Some(profile) = a.profile() else {
            return root.child(style.note(if a.busy {
                "正在更新登录状态…"
            } else {
                "暂时没有可显示的资料。"
            }));
        };
        let pair = |key, value: String| {
            row()
                .h(px(24.))
                .gap(px(12.))
                .text_size(px(13.))
                .child(
                    style
                        .note(key)
                        .text_size(px(13.))
                        .text_color(rgb(style.detail)),
                )
                .child(gap())
                .child(div().min_w_0().truncate().child(value))
        };
        let mut details = panel(style)
            .flex_1()
            .gap(px(10.))
            .p(px(20.))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(style.title("个人资料"))
                    .child(gap())
                    .child(style.button(
                        self.account_action(
                            "account-switcher",
                            Do::Switch(super::switcher::Action::Open),
                            cx,
                        ),
                        I::ArrowLeftRight,
                        "切换账号",
                        false,
                    ))
                    .child(style.button(
                        self.account_action(
                            "account-personal",
                            Do::Personal(super::personal::Action::Open),
                            cx,
                        ),
                        I::FilePen,
                        "编辑资料",
                        false,
                    ))
                    .child(style.button(
                        self.account_action(
                            "account-security",
                            Do::Personal(super::personal::Action::Security),
                            cx,
                        ),
                        I::ShieldCheck,
                        "账号安全",
                        false,
                    )),
            )
            .child(pair("账号 ID", profile.account.user_id().to_string()))
            .child(pair(
                "邮箱",
                profile.email.clone().unwrap_or_else(|| "—".into()),
            ));
        // The profile's quota is a raw count. Only an account-bound report
        // carries a converted wallet amount for a Xingmang account.
        let report = a.home_overview();
        let mut wallet_card = style.amount_card().flex_1().p(px(20.)).gap(px(10.));
        let (label, value) = match profile.balance {
            Balance::Xingmang {
                remaining,
                used,
                requests,
            } => {
                let remaining = remaining.map_or_else(|| "—".into(), |v| v.to_string());
                details = details
                    .child(pair(
                        "已用额度",
                        used.map_or_else(|| "—".into(), |v| v.to_string()),
                    ))
                    .child(pair(
                        "请求次数",
                        requests.map_or_else(|| "—".into(), |v| v.to_string()),
                    ));
                if let Some(micros) = report.and_then(|data| data.wallet_micro_usd) {
                    details = details.child(pair("剩余额度", remaining));
                    ("账号余额", wallet(Some(micros)))
                } else {
                    ("剩余额度", remaining)
                }
            }
            Balance::Legacy { amount } => ("余额（美元）", amount.to_string()),
        };
        wallet_card = wallet_card
            .child(
                row()
                    .gap(px(8.))
                    .child(style.title(label))
                    .child(gap())
                    .child(glyph(I::Coins, 18.).text_color(rgb(style.accent))),
            )
            .child(
                div()
                    .text_size(px(if value.len() > 14 { 20. } else { 30. }))
                    .line_height(px(36.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(style.number))
                    .child(value),
            )
            .when_some(report, |d, report| {
                d.child(style.divider())
                    .child(pair(
                        "我的订阅",
                        match &report.plan {
                            Some(plan) => plan.name.clone().unwrap_or_else(|| "有效订阅".into()),
                            None if report.subscription_known => "暂无有效订阅".into(),
                            None => "尚未读取".into(),
                        },
                    ))
                    .when_some(report.plan.as_ref(), |d, plan| {
                        d.child(style.note(format!("至 {}", plan.ends_at)))
                    })
            });
        let cards = div()
            .flex()
            .gap(px(14.))
            .when(width < 590., |d| d.flex_col())
            .child(wallet_card)
            .child(details);
        root.child(cards).child(
            row()
                .gap(px(10.))
                .py(px(8.))
                .child(glyph(I::Lock, 14.).text_color(rgb(style.muted)))
                .child(style.note("关闭工作台或退出登录后，本机不保留账号。")),
        )
    }
}
