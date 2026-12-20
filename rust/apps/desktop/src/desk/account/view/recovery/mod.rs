//! Native recovery dialog adapted from the handoff's three-step layout.
//! The account page already owns scrolling, keyboard routing and busy state.
use super::*;
use crate::desk::account::recovery::{Action, Stage};
mod field;
mod forms;
use field::Field;

fn heading_for(stage: Stage) -> (&'static str, Option<usize>) {
    match stage {
        Stage::Website => ("找回历史账号密码", None),
        Stage::Email => ("找回密码", Some(1)),
        Stage::Code => ("找回密码", Some(2)),
        Stage::Password => ("设置新密码", Some(3)),
        Stage::Temporary => ("使用临时密码", Some(3)),
        Stage::SignedIn => ("保管临时密码", None),
        Stage::Factor => ("两步验证", None),
        Stage::ConfirmExit => ("放弃本次找回？", None),
    }
}

fn progress(step: usize, style: AccountTheme) -> Div {
    let mut steps = row().w_full().gap(px(7.));
    for (index, label) in ["填邮箱", "验证邮件", "设密码"].into_iter().enumerate() {
        let current = index + 1;
        let active = current <= step;
        let color = if active { style.accent } else { style.muted };
        if current != 1 {
            steps = steps.child(div().flex_1().min_w_0().h(px(1.)).bg(rgb(if active {
                style.gold
            } else {
                style.track
            })));
        }
        steps = steps.child(
            row()
                .gap(px(5.))
                .text_size(px(12.))
                .text_color(rgb(color))
                .font_weight(if active {
                    FontWeight::SEMIBOLD
                } else {
                    FontWeight::MEDIUM
                })
                .child(
                    row()
                        .size(px(21.))
                        .rounded_full()
                        .justify_center()
                        .bg(rgb(if active { style.soft } else { style.well }))
                        .when(current < step, |d| d.child(glyph(I::Check, 13.)))
                        .when(current >= step, |d| d.child(current.to_string())),
                )
                .child(label),
        );
    }
    steps
}

impl Desk {
    pub(super) fn recovery_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let a = &self.account;
        // Guard the view as well as the controller. A stale primary stage
        // can never display recovery controls in the historical package.
        let stage = if a.realm == Realm::Legacy {
            Stage::Website
        } else {
            a.recovery.stage
        };
        let (title, step) = heading_for(stage);
        let style = AccountTheme::new(self.light);
        let compact = width <= 800.;
        let mut header = row()
            .h(px(30.))
            .child(heading(title).text_size(px(17.)).line_height(px(24.)))
            .child(gap());
        if matches!(stage, Stage::Email | Stage::Code | Stage::Factor) {
            let label = if stage == Stage::Factor {
                "返回上一步"
            } else {
                "返回登录"
            };
            header = header.child(self.recovery_link("recovery-back", Action::Back, label, cx));
        } else if matches!(stage, Stage::Password | Stage::Temporary) {
            header = header.child(self.recovery_link(
                "recovery-exit",
                Action::RequestExit,
                "退出找回",
                cx,
            ));
        }
        let mut dialog = panel(style)
            .w(px(width.min(460.)))
            .flex_shrink_0()
            .rounded(px(10.))
            .bg(rgb(style.pick(0xffffff, 0x1a1c22)))
            .p(px(if compact { 14. } else { 19. }))
            .gap(px(if compact { 9. } else { 16. }))
            .text_size(px(13.))
            .line_height(px(20.))
            .child(header)
            .when_some(step, |d, n| d.child(progress(n, style)))
            .when_some(a.notice, |d, message| {
                let info = message.starts_with("已重新")
                    || message.starts_with("离线练习")
                    || message.starts_with("临时密码已选中");
                let tone = if info { style.info } else { style.bad };
                d.child(
                    div()
                        .w_full()
                        .px(px(12.))
                        .py(px(9.))
                        .rounded(px(9.))
                        .bg(rgba((tone << 8) | 0x14))
                        .text_color(rgb(tone))
                        .child(message),
                )
            });
        if !a.online && stage != Stage::Website && a.notice.is_none() {
            dialog = dialog
                .child(style.note("离线练习只使用示例资料，不发送邮件，也不会修改真实密码。"));
        }
        let content = match stage {
            Stage::Website => self.recovery_website(cx),
            Stage::Email => self.recovery_mail(cx),
            Stage::Code => self.recovery_code(cx),
            Stage::Password => self.recovery_password(cx).when(compact, |d| d.gap(px(10.))),
            Stage::Temporary | Stage::SignedIn => {
                self.recovery_temporary(stage == Stage::SignedIn, cx)
            }
            Stage::Factor => self.recovery_factor(cx),
            Stage::ConfirmExit => self.recovery_exit(cx),
        };
        stack().w_full().items_center().child(
            dialog
                .child(content)
                .id("recovery-dialog")
                .tab_group()
                .role(Role::Dialog)
                .aria_label(title),
        )
    }

    fn recovery_link(
        &self,
        id: &'static str,
        action: Action,
        label: &'static str,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        self.auth_button(id, Do::Recovery(action), cx)
            .aria_label(label)
            .text_color(rgb(AccountTheme::new(self.light).accent))
            .font_weight(FontWeight::MEDIUM)
            .hover(|d| d.underline())
            .child(label)
    }

    fn recovery_submit(
        &self,
        id: &'static str,
        action: Action,
        label: &'static str,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        self.submit_auth(
            id,
            Do::Recovery(action),
            if self.account.busy {
                "处理中…"
            } else {
                label
            },
            cx,
        )
    }
}
