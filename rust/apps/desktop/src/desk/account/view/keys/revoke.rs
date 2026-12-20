use super::*;
use xingmang_account_service::keys::{Replacement, ReplacementState, RevokeReview};

impl View<'_, '_> {
    pub(super) fn revoke(&self, review: Option<&RevokeReview>) -> Div {
        let style = self.style;
        let card = panel(style).p(px(20.)).gap(px(14.));
        let Some(review) = review else {
            return card.child(style.note("正在撤销并核对工具配置，请稍候…"));
        };
        let key = review.key();
        card.child(style.title(format!("撤销「{}」？", review.name())))
            .child(style.note(format!(
                "{}  ·  {}  ·  编号 {}",
                key.masked,
                key.group,
                key.id()
            )))
            .child(
                style
                    .note("撤销后密钥即失效，无法恢复。其他使用它的应用需要更换密钥。")
                    .text_color(rgb(style.bad)),
            )
            .when_some(review.tool(), |d, tool| {
                let message = if review.expired() {
                    "旧密钥已过期。撤销后，需要再次确认才能换成永久有效的新密钥。"
                } else {
                    "撤销后将尝试自动更换密钥。如果换新失败，工具可能暂时无法连接。"
                };
                d.child(
                    style
                        .note(format!("{} 正在使用这把密钥。{message}", tool.title()))
                        .text_color(rgb(style.warn)),
                )
            })
            .child(self.confirm(
                "keys-revoke-confirm",
                Action::ConfirmRevoke,
                I::Trash,
                "确认撤销",
            ))
    }

    pub(super) fn replace_expired(&self, item: &Replacement) -> Div {
        let style = self.style;
        panel(style)
            .p(px(20.))
            .gap(px(14.))
            .child(style.title(item.tool().title()))
            .child(
                style
                    .note("旧密钥已过期。确认后将签发一把永久有效的新密钥并尝试更新此工具的配置。")
                    .text_color(rgb(style.warn)),
            )
            .child(self.confirm(
                "keys-replace-confirm",
                Action::ConfirmReplacement,
                I::RefreshCw,
                "确认更换",
            ))
    }

    fn confirm(&self, id: &'static str, action: Action, icon: I, label: &'static str) -> Div {
        row()
            .gap(px(10.))
            .child(gap())
            .child(self.button("keys-review-cancel", Action::Back, I::X, "取消", false))
            .child(
                self.button(id, action, icon, label, false)
                    .text_color(rgb(self.style.bad)),
            )
    }

    pub(super) fn replacements(&self, mut body: Div) -> Div {
        let style = self.style;
        if let Some(error) = self.state.replacement_error {
            return body.child(
                style
                    .note(format!(
                        "未能核对工具换新状态，暂时不能撤销。{}",
                        error.message()
                    ))
                    .text_color(rgb(style.warn)),
            );
        }
        for (index, item) in self.state.replacements.iter().enumerate() {
            let (action, label) = match item.state() {
                ReplacementState::Configure => (Action::Configure(index), "前往配置"),
                ReplacementState::Retry => (Action::Replace(index), "重新更换"),
                ReplacementState::Expired => (Action::Replace(index), "确认更换…"),
                ReplacementState::Unconfirmed => (Action::Replace(index), "刷新核对"),
            };
            let message = format!("{}  ·  {}", item.tool().title(), item.message());
            body = body.child(
                row()
                    .gap(px(10.))
                    .p(px(12.))
                    .rounded(px(8.))
                    .bg(rgb(style.soft))
                    .child(glyph(I::TriangleAlert, 16.).text_color(rgb(style.warn)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(style.note(message).text_color(rgb(style.warn))),
                    )
                    .child(self.button(
                        ("keys-replace", index),
                        action,
                        I::ChevronRight,
                        label,
                        false,
                    )),
            );
        }
        body
    }
}
