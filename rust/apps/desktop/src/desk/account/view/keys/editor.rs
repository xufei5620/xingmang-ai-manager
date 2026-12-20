use super::*;

impl View<'_, '_> {
    pub(super) fn editor(&self, form: &Editor) -> Div {
        let style = self.style;
        let mut body = panel(style).p(px(18.)).gap(px(14.));
        if let Some(tool) = &form.tool {
            body = body.child(style.title(tool.tool().title()));
        }
        if let Some(key) = form.key.as_ref().or_else(|| form.tool.as_ref()?.key()) {
            let calendar = Calendar::local(jiff::Timestamp::now().as_second()).ok();
            body = body.child(style.note(format!(
                "{}  ·  {}  ·  {}  ·  有效期  {}",
                key.name,
                key.masked,
                allowance(key),
                date(calendar.as_ref(), key.expires_at, "永久")
            )));
        }
        if form.tool.is_none() {
            let tip = if self.desk.account.realm == Realm::Xingmang {
                "最多 50 字节，约 16 个汉字"
            } else {
                "最多 100 个字符"
            };
            body = body
                .child(
                    stack()
                        .gap(px(6.))
                        .child(
                            row()
                                .gap(px(10.))
                                .child(style.title("名称"))
                                .child(style.note(tip)),
                        )
                        .child(self.input(&form.name, "密钥名称")),
                )
                .child(self.groups(form));
        }
        let mut caps = style.segments().flex_wrap();
        for (i, (choice, label)) in [
            (Cap::Keep, "保持不变"),
            (Cap::Amount, "设置上限"),
            (Cap::Unlimited, "不限额度"),
        ]
        .into_iter()
        .enumerate()
        {
            if choice == Cap::Keep && form.key.is_none() {
                continue;
            }
            caps = caps.child(
                style
                    .segment(
                        self.action(("keys-cap", i), Action::Cap(choice)),
                        form.cap == choice,
                    )
                    .child(label),
            );
        }
        body = body.child(style.divider()).child(
            row()
                .gap(px(14.))
                .flex_wrap()
                .child(style.title("剩余额度"))
                .child(caps),
        );
        if form.cap == Cap::Amount {
            body = body.child(
                row()
                    .gap(px(10.))
                    .child(
                        div()
                            .w(px(218.))
                            .child(self.input(&form.amount, "剩余额度（美元）")),
                    )
                    .child(style.note("美元，须大于 0")),
            );
        } else if form.cap == Cap::Unlimited {
            body = body.child(
                style
                    .note("这把密钥将不设单独的额度上限，仍受账号余额和订阅限制。")
                    .text_color(rgb(style.warn)),
            );
        }
        if form.tool.is_none() {
            let mut terms = style.segments().flex_wrap();
            for (i, (choice, label)) in [
                (Term::Keep, "保持不变"),
                (Term::Never, "永久"),
                (Term::Days30, "30 天"),
                (Term::Days90, "90 天"),
                (Term::Custom, "自定日期"),
            ]
            .into_iter()
            .enumerate()
            {
                if choice == Term::Keep && form.key.is_none() {
                    continue;
                }
                terms = terms.child(
                    style
                        .segment(
                            self.action(("keys-term", i), Action::Term(choice)),
                            form.term == choice,
                        )
                        .child(label),
                );
            }
            body = body.child(
                row()
                    .gap(px(14.))
                    .flex_wrap()
                    .child(style.title("有效期"))
                    .child(terms),
            );
            if form.term == Term::Custom {
                body = body.child(
                    row()
                        .gap(px(10.))
                        .flex_wrap()
                        .child(div().w(px(218.)).child(self.input(&form.date, "到期时间")))
                        .child(style.note("本机时间，只填日期时有效至当天结束。")),
                );
            }
        }
        let save = if form.tool.is_some() {
            "保存额度"
        } else if form.key.is_none() {
            "创建密钥"
        } else {
            "保存修改"
        };
        body.child(style.divider()).child(
            row()
                .gap(px(10.))
                .child(gap())
                .child(self.button("keys-cancel", Action::Back, I::X, "取消", false))
                .when(form.available(), |d| {
                    d.child(self.button("keys-save", Action::Save, I::Check, save, true))
                }),
        )
    }

    fn groups(&self, form: &Editor) -> Div {
        let style = self.style;
        let mut body = stack().gap(px(6.)).child(
            row()
                .gap(px(8.))
                .child(style.title("分组"))
                .child(gap())
                .child(self.button(
                    "keys-groups",
                    Action::Groups,
                    I::RefreshCw,
                    "刷新分组",
                    false,
                )),
        );
        if !form.groups.is_empty() {
            let mut choices = style.segments().flex_wrap();
            for (i, group) in form.groups.iter().enumerate() {
                choices = choices.child(
                    style
                        .segment(
                            self.action(("keys-group", i), Action::Group(i)),
                            &form.group == group,
                        )
                        .max_w(px(280.))
                        .child(div().truncate().child(group.clone())),
                );
            }
            body = body.child(choices);
        }
        if !form.available() {
            let hint = if self.state.loading() {
                "正在读取可用分组…"
            } else if form.groups.is_empty() {
                "没有可用分组，请刷新后再保存。"
            } else {
                "原分组已不可用，请重新选择。"
            };
            body = body.child(style.note(hint).text_color(rgb(style.warn)));
        }
        body
    }
}
