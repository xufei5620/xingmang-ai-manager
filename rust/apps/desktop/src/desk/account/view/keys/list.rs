use super::*;
use xingmang_account_service::keys::ToolLimit;

impl View<'_, '_> {
    pub(super) fn list(&self) -> Div {
        let style = self.style;
        let mut body = panel(style).p(px(16.)).gap(px(12.));
        let Some(search) = &self.state.search else {
            return body;
        };
        if !self.state.loading() {
            body = self.replacements(body);
        }
        let filter = row()
            .gap(px(8.))
            .flex_wrap()
            .child(
                div()
                    .min_w(px(160.))
                    .flex_1()
                    .child(self.input(search, "按名称或分组搜索")),
            )
            .child(self.button("keys-search", Action::Search, I::Search, "搜索", false))
            .when(!self.state.query.keyword.is_empty(), |d| {
                d.child(self.button("keys-clear", Action::Clear, I::X, "清除", false))
            })
            .child(self.button("keys-refresh", Action::Refresh, I::RefreshCw, "刷新", false));
        body = body.child(filter);
        let Some(data) = &self.state.page else {
            return body.child(style.note(if self.state.loading() {
                "正在读取密钥列表…"
            } else {
                "没有可显示的列表，请刷新核对。"
            }));
        };
        let count = data.total.div_ceil(data.page_size).max(1);
        let mut sizes = style.segments();
        for size in [5, 20, 50] {
            sizes = sizes.child(
                style
                    .segment(
                        self.action(("keys-size", size), Action::Size(size)),
                        data.page_size == size,
                    )
                    .child(size.to_string()),
            );
        }
        let pager = row()
            .gap(px(8.))
            .flex_wrap()
            .child(style.note(format!(
                "共 {} 把  ·  第 {} / {count} 页",
                data.total, data.page
            )))
            .child(gap())
            .child(style.note("每页"))
            .child(sizes)
            .when(data.page > 1, |d| {
                d.child(self.button(
                    "keys-prev",
                    Action::Page(data.page - 1),
                    I::ChevronLeft,
                    "上一页",
                    false,
                ))
            })
            .when(data.page < count, |d| {
                d.child(self.button(
                    "keys-next",
                    Action::Page(data.page + 1),
                    I::ChevronRight,
                    "下一页",
                    false,
                ))
            });
        body = body.child(pager);
        if data.keys.is_empty() {
            return body.child(
                style
                    .note(if self.state.query.keyword.is_empty() {
                        "还没有密钥，可点「新建密钥」。"
                    } else {
                        "没有符合条件的密钥。"
                    })
                    .py(px(16.)),
            );
        }
        let calendar = Calendar::local(jiff::Timestamp::now().as_second()).ok();
        for key in &data.keys {
            body = body
                .child(style.divider())
                .child(self.key_row(key, calendar.as_ref()));
        }
        body
    }

    fn key_row(&self, key: &Key, calendar: Option<&Calendar>) -> Div {
        let style = self.style;
        let id = key.id();
        let index = id as usize;
        let (label, tint) = match key.status {
            KeyStatus::Enabled => ("已启用", style.ok),
            KeyStatus::Disabled => ("已停用", style.muted),
            KeyStatus::Expired => ("已过期", style.warn),
            KeyStatus::Exhausted => ("额度用尽", style.bad),
        };
        let shown = self
            .state
            .shown
            .as_ref()
            .filter(|s| s.value.id() == id && s.value.expose().is_some());
        let title = row()
            .gap(px(9.))
            .flex_1()
            .min_w_0()
            .child(style.title(key.name.clone()).truncate())
            .child(badge(label, tint))
            .when_some(key.in_use_by, |d, tool| {
                d.child(badge(format!("{} 在用", tool.title()), style.info))
            });
        let controls = row()
            .gap(px(6.))
            .flex_wrap()
            .child(self.button(
                ("keys-show", index),
                Action::Show(id),
                I::Eye,
                if shown.is_some() { "隐藏" } else { "显示" },
                false,
            ))
            .child(self.button(
                ("keys-edit", index),
                Action::Edit(id),
                I::Pencil,
                "编辑",
                false,
            ))
            .when(self.state.replacement_error.is_none(), |d| {
                d.child(
                    self.button(
                        ("keys-revoke", index),
                        Action::Revoke(id),
                        I::Trash,
                        "撤销",
                        false,
                    )
                    .text_color(rgb(style.bad)),
                )
            })
            .when(key.can_enable(), |d| {
                d.child(self.button(
                    ("keys-enable", index),
                    Action::Enable(id),
                    I::Check,
                    "启用",
                    false,
                ))
            });
        let first = div()
            .flex()
            .gap(px(8.))
            .when(self.compact, |d| d.flex_col())
            .when(!self.compact, |d| d.items_center())
            .child(title)
            .child(controls);
        let info = row()
            .gap(px(12.))
            .flex_wrap()
            .child(style.note(key.masked.clone()).text_color(rgb(style.detail)))
            .child(
                style
                    .note(key.group.clone())
                    .truncate()
                    .text_color(rgb(style.info)),
            )
            .child(style.note(allowance(key)).text_color(rgb(style.detail)));
        let dates = row()
            .flex_wrap()
            .gap(px(12.))
            .child(style.note(format!("创建于 {}", date(calendar, key.created_at, "—"))))
            .child(style.note(format!(
                "有效期  {}",
                date(calendar, key.expires_at, "永久")
            )))
            .when_some(key.accessed_at, |d, stamp| {
                d.child(style.note(format!("最近使用  {}", date(calendar, Some(stamp), "—"))))
            });
        stack()
            .gap(px(5.))
            .min_w_0()
            .child(first)
            .child(info)
            .child(dates)
            .when_some(shown, |d, shown| {
                d.child(
                    row()
                        .gap(px(10.))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .child(self.input(&shown.input, "当前密钥，只读")),
                        )
                        .child(self.button(
                            ("keys-select", index),
                            Action::Select(id),
                            I::Copy,
                            "选中",
                            false,
                        )),
                )
                .child(
                    style
                        .note("选中后用系统快捷键复制，剪贴板内容请自行清理。")
                        .text_color(rgb(style.warn)),
                )
            })
    }

    pub(super) fn tools(&self, rows: &[Arc<ToolLimit>]) -> Div {
        let style = self.style;
        let mut body =
            panel(style).p(px(18.)).gap(px(14.)).child(
                row()
                    .gap(px(12.))
                    .child(div().flex_1().child(style.note(
                        "额度用尽时，这把密钥的请求会被拒绝。若多个工具共用它，都会受到影响。",
                    )))
                    .child(self.button(
                        "keys-reload-tools",
                        Action::Refresh,
                        I::RefreshCw,
                        "刷新",
                        false,
                    )),
            );
        if rows.is_empty() && !self.state.loading() {
            body = body.child(style.note("暂无可显示的工具额度。"));
        }
        for (i, entry) in rows.iter().enumerate() {
            let mut line = row()
                .gap(px(10.))
                .child(style.title(entry.tool().title()))
                .child(gap());
            let subtitle = if let Some(key) = entry.key() {
                line = line.child(self.button(
                    ("keys-tool", i),
                    Action::Limit(i),
                    I::SlidersHorizontal,
                    "调整额度",
                    false,
                ));
                format!(
                    "{}  ·  {}  ·  {}  ·  {}",
                    key.name,
                    key.group,
                    key.masked,
                    allowance(key)
                )
            } else {
                "尚无对应密钥，请先在「安装与配置」中关联工具。".to_owned()
            };
            body = body
                .child(style.divider())
                .child(stack().gap(px(5.)).child(line).child(style.note(subtitle)));
        }
        body
    }
}
