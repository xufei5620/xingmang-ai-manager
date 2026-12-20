use super::super::view::AccountTheme;
use super::*;

impl Desk {
    pub(super) fn usage_list(&self, data: &Entries, width: f32, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let compact = width < 850.;
        let page = &data.page;
        let stats = &page.stats;
        let bill = &self.account.billing;
        let label = |v: Option<u64>| v.map_or_else(|| "—".to_owned(), digits);
        let scope =
            if data.filters.request_id.is_empty() && data.filters.upstream_request_id.is_empty() {
                "匹配花费"
            } else {
                "合计（忽略编号）"
            };
        let mut root = stack().gap(px(13.)).min_w_0().child(super::chart::metrics(
            [
                (scope, cost(stats.cost_usd), I::Coins),
                ("记录数", digits(page.total), I::FileText),
                (
                    "每分钟请求",
                    stats.rpm.map_or_else(|| "—".into(), |n| format!("{n:.1}")),
                    I::Activity,
                ),
                (
                    "每分钟 Token",
                    stats
                        .tpm
                        .map_or_else(|| "—".into(), |n| digits(n.round() as u64)),
                    I::Zap,
                ),
            ],
            width,
            style,
        ));
        if page.discarded_count > 0 {
            root = root.child(
                style
                    .note(format!("本页有 {} 条记录无法读取。", page.discarded_count))
                    .text_color(rgb(style.warn)),
            );
        }
        let pages = page.total.div_ceil(bill.size).max(1);
        let mut pager = row().gap(px(7.)).child(style.note("每页"));
        let mut choices = style.segments();
        for size in [10u64, 20, 50, 100] {
            let button = self.account_action(
                ("usage-size", size as usize),
                Do::Billing(Action::Size(size)),
                cx,
            );
            choices = choices.child(
                style
                    .segment(button, bill.size == size)
                    .child(size.to_string()),
            );
        }
        pager = pager
            .child(choices)
            .child(gap())
            .when(page.page > 1, |d| {
                d.child(
                    self.account_action("usage-prev", Do::Billing(Action::Page(page.page - 1)), cx)
                        .size(px(29.))
                        .justify_center()
                        .aria_label("上一页")
                        .child(glyph(I::ChevronLeft, 18.)),
                )
            })
            .child(style.note(format!("{} / {pages}", page.page)))
            .when(page.page < pages, |d| {
                d.child(
                    self.account_action("usage-next", Do::Billing(Action::Page(page.page + 1)), cx)
                        .size(px(29.))
                        .justify_center()
                        .aria_label("下一页")
                        .child(glyph(I::ChevronRight, 18.)),
                )
            });
        root = root.child(pager);
        if page.records.is_empty() {
            return root.child(panel(style).p(px(25.)).child(style.note(
                if !data.filters.is_empty() {
                    "没有符合筛选条件的记录，试试清除筛选。"
                } else {
                    "所选时段没有调用记录。"
                },
            )));
        }
        let time_width = if compact { 122. } else { 154. };
        let token_width = if compact { 78. } else { 140. };
        let cost_width = if compact { 85. } else { 106. };
        let mut table = panel(style).overflow_hidden().child(
            row()
                .px(px(14.))
                .h(px(36.))
                .gap(px(10.))
                .bg(rgb(style.well))
                .child(style.note("本地时间").w(px(time_width)))
                .child(style.note("模型").flex_1().min_w_0())
                .child(style.note("状态").w(px(100.)))
                .child(
                    style
                        .note(if compact {
                            "Token"
                        } else {
                            "输入 / 输出 Token"
                        })
                        .text_right()
                        .w(px(token_width)),
                )
                .child(style.note("花费").w(px(cost_width)).text_right())
                .child(div().w(px(14.))),
        );
        for (i, record) in page.records.iter().enumerate() {
            let time = record
                .created_at_unix
                .and_then(|t| data.clock.local_time(t))
                .unwrap_or_else(|| "—".into());
            let amount = if compact {
                label(
                    record
                        .prompt_tokens
                        .zip(record.completion_tokens)
                        .and_then(|(x, y)| x.checked_add(y)),
                )
            } else {
                format!(
                    "{} / {}",
                    label(record.prompt_tokens),
                    label(record.completion_tokens)
                )
            };
            let state = style.status(record.status);
            let name = record.model.clone().unwrap_or_else(|| "未提供".into());
            let row = self
                .account_action(("usage-log", i), Do::Billing(Action::Detail(i)), cx)
                .w_full()
                .px(px(14.))
                .h(px(43.))
                .gap(px(10.))
                .text_size(px(13.))
                .rounded_none()
                .child(style.note(time).w(px(time_width)).flex_shrink_0())
                .child(div().flex_1().min_w_0().truncate().child(name))
                .child(
                    row()
                        .w(px(100.))
                        .flex_shrink_0()
                        .child(badge(record.status.label(), state)),
                )
                .child(
                    style
                        .note(amount)
                        .text_right()
                        .w(px(token_width))
                        .truncate()
                        .flex_shrink_0(),
                )
                .child(
                    div()
                        .text_right()
                        .w(px(cost_width))
                        .truncate()
                        .flex_shrink_0()
                        .child(cost(record.cost_usd)),
                )
                .child(glyph(I::ChevronRight, 14.).text_color(rgb(style.muted)));
            table = table.child(style.divider()).child(row);
        }
        root.child(table)
    }
}
