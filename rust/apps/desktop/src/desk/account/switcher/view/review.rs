use super::*;

impl View<'_, '_> {
    fn name(&self, id: AccountId) -> String {
        self.state
            .saved
            .iter()
            .find(|row| row.id == id)
            .map(|row| row.name.clone())
            .unwrap_or_else(|| match (id.realm(), id.user_id()) {
                (_, 72) => "山谷工作室".into(),
                (Realm::Legacy, _) => "归航计划".into(),
                _ => "海边工作室".into(),
            })
    }

    pub(super) fn review(&self) -> Div {
        let style = self.style;
        let card = panel(style).p(px(20.)).gap(px(14.));
        let intent = match self.state.stage {
            Stage::List => return card,
            Stage::Review(intent, _)
            | Stage::Paid(intent, _)
            | Stage::Waiting(intent, _)
            | Stage::Factor(intent, _) => intent,
        };
        let name = self.name(intent.owner());
        let (title, message, confirm, warning) = match self.state.stage {
            Stage::Paid(..) => (
                "正在生成图片".to_owned(),
                "继续切换会中断出图，已经提交的任务仍可能计费。可以先等图片生成完毕。",
                "仍然切换",
                true,
            ),
            Stage::Waiting(..) => (
                "正在等待工具操作结束".to_owned(),
                "当前账号保持不变。等待超过 30 秒会自动取消本次请求。",
                "",
                false,
            ),
            Stage::Factor(..) => (
                format!("验证「{name}」的登录"),
                "使用本地示例验证码完成两步验证，无需输入真实验证码。",
                "完成练习验证",
                false,
            ),
            Stage::Review(_, _) => match intent {
                Intent::Remove(_) => (
                    format!("移除「{name}」？"),
                    "仅移除本次保存的登录信息，当前账号和工具配置保持不变。",
                    "确认移除",
                    true,
                ),
                Intent::Expire(_) => (
                    format!("模拟「{name}」登录过期？"),
                    "这会使备用账号的示例登录失效。当前账号保持不变，可随时练习重新登录。",
                    "模拟过期",
                    true,
                ),
                Intent::Switch(_) => (
                    format!("切换到「{name}」？"),
                    "将重新核对目标账号。登录失效时仍会保留当前账号。",
                    "确认切换",
                    false,
                ),
                Intent::Add(_) => (
                    format!("添加并切换到「{name}」？"),
                    "使用内置示例完成练习登录。当前账号会保留在本窗口，之后可以切回。",
                    "练习登录并切换",
                    false,
                ),
                Intent::Relogin(_) => (
                    format!("重新登录「{name}」？"),
                    "重新核对示例账号的身份。仅在登录成功且身份一致时切换。",
                    "重新登录并切换",
                    false,
                ),
            },
            Stage::List => return card,
        };
        let mut card =
            card.child(style.title(title))
                .child(style.note(message).text_color(rgb(if warning {
                    style.warn
                } else {
                    style.detail
                })));
        if matches!(self.state.stage, Stage::Review(..))
            && !matches!(intent, Intent::Remove(_) | Intent::Expire(_))
        {
            let selected = self
                .state
                .selection
                .iter()
                .flat_map(Selection::candidates)
                .filter(|item| item.eligible() && item.selected)
                .map(|item| item.tool.title())
                .collect::<Vec<_>>();
            let text = if selected.is_empty() {
                "仅切换账号，所有工具保持不变。".to_owned()
            } else {
                format!("模拟同步  ·  {}。不会改动本机配置。", selected.join("、"))
            };
            card = card.child(
                style
                    .note(text)
                    .p(px(12.))
                    .rounded(px(8.))
                    .bg(rgb(style.well)),
            );
        }
        card.child(
            row()
                .gap(px(10.))
                .flex_wrap()
                .child(gap())
                .child(style.button(
                    self.action("switch-cancel", Action::Back),
                    I::X,
                    if matches!(self.state.stage, Stage::Paid(..)) {
                        "等它出完"
                    } else {
                        "取消"
                    },
                    false,
                ))
                .when(!confirm.is_empty(), |d| {
                    d.child(
                        style
                            .button(
                                self.action("switch-confirm", Action::Confirm(self.state.revision)),
                                if matches!(intent, Intent::Remove(_)) {
                                    I::Trash
                                } else {
                                    I::Check
                                },
                                confirm,
                                !warning,
                            )
                            .when(warning, |button| {
                                button
                                    .text_color(rgb(style.bad))
                                    .border_color(rgb(style.bad))
                                    .bg(rgba((style.bad << 8) | 0x16))
                            }),
                    )
                }),
        )
    }
}
