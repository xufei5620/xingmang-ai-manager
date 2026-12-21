use super::super::view::AccountTheme;
use super::*;

impl Desk {
    pub(in crate::desk::account) fn billing_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let a = &self.account;
        let b = &a.billing;
        let mut root = stack().min_w_0().gap(px(14.));
        let button = |id: &'static str, act: Action| self.account_action(id, Do::Billing(act), cx);
        let mut top = row().flex_wrap().gap(px(10.)).child(
            button("bill-back", Action::Back)
                .h(px(34.))
                .gap(px(3.))
                .text_size(px(12.5))
                .text_color(rgb(style.detail))
                .child(glyph(I::ChevronLeft, 14.))
                .child(if a.tasks.nested() {
                    "返回任务"
                } else if b.detail.is_some() || b.form.is_some() {
                    "返回明细"
                } else {
                    "返回资料"
                }),
        );
        if let Some(form) = &b.form {
            return root
                .child(top.child(heading("筛选调用")).when(b.loading(), |d| {
                    d.child(style.note("正在查询…").text_color(rgb(style.info)))
                }))
                .child(form.render(self, cx));
        }
        if let Some(i) = b.detail
            && let Some(data) = &b.entries
            && let Some(record) = data.page.records.get(i)
        {
            let time = record
                .created_at_unix
                .and_then(|t| data.clock.local_time(t))
                .unwrap_or_else(|| "未提供".into());
            return root
                .child(top.child(heading("调用详情")))
                .child(self.receipt(record, &time, width, cx));
        }
        let extra = a.prices.active() || a.tasks.active();
        let mut tabs = style.segments().flex_wrap();
        for (id, label, tab, act) in [
            ("usage-chart", "用量概览", Tab::Overview, Action::Chart),
            ("usage-list", "调用明细", Tab::List, Action::List),
        ] {
            tabs = tabs.child(
                style
                    .segment(button(id, act), !extra && b.tab == tab)
                    .justify_center()
                    .min_w(px(78.))
                    .child(label),
            );
        }
        if a.realm == Realm::Xingmang {
            for (id, label, selected, action) in [
                (
                    "usage-tasks",
                    "生成任务",
                    a.tasks.active(),
                    Do::Tasks(tasks::Action::Open),
                ),
                (
                    "usage-prices",
                    "价格表",
                    a.prices.active(),
                    Do::Prices(prices::Action::Open),
                ),
            ] {
                tabs = tabs.child(
                    style
                        .segment(self.account_action(id, action, cx), selected)
                        .justify_center()
                        .min_w(px(78.))
                        .child(label),
                );
            }
        }
        top = top.child(tabs).child(gap());
        if a.realm == Realm::Xingmang {
            if a.tasks.active() {
                return root.child(top).child(self.tasks_page(width, cx));
            }
            if a.prices.active() {
                return root.child(top).child(self.prices_page(width, cx));
            }
        }
        if b.task.is_some() {
            top = top.child(style.note("正在读取…").text_color(rgb(style.info)));
        } else {
            top = top.child(style.button(
                button("usage-refresh", Action::Refresh),
                I::RefreshCw,
                "刷新",
                false,
            ));
        }
        root = root.child(top);
        let mut line = row().gap(px(7.));
        if a.realm == Realm::Xingmang {
            let mut ranges = style.segments();
            for (index, range) in UsageRange::ALL.into_iter().enumerate() {
                let custom = b.custom_dates();
                let action = self.account_action(
                    ("usage-range", index),
                    Do::Billing(Action::Range(range)),
                    cx,
                );
                ranges = ranges.child(
                    style
                        .segment(action, !custom && range == b.range)
                        .child(range.label()),
                );
            }
            line = line.child(ranges);
        } else {
            line = line.child(badge(
                if b.tab == Tab::List {
                    "历史站 · 本地日期"
                } else {
                    "历史站 · 累计数据"
                },
                style.info,
            ));
        }
        line = line.child(gap());
        if b.tab == Tab::List {
            if b.entries.as_ref().is_some_and(|d| !d.filters.is_empty()) {
                line = line.child(
                    button("usage-clear", Action::Reset)
                        .text_size(px(13.))
                        .text_color(rgb(style.accent))
                        .child("清除筛选"),
                );
            }
            line = line.child(style.button(
                button("usage-filter", Action::Filters),
                I::ListFilter,
                "筛选",
                false,
            ));
            root = root.child(line);
            if let Some(entries) = &b.entries {
                return root.child(self.usage_list(entries, width, cx));
            }
        } else if let Some(view) = &b.overview {
            line = line.child(style.note(format!("更新于 {}", view.loaded_at)));
            return root
                .child(line)
                .child(super::chart::overview(view, width, style));
        }
        root.child(
            panel(style)
                .p(px(24.))
                .child(style.note(if b.task.is_some() {
                    "正在读取当前账号的用量与订阅。"
                } else {
                    "暂无可显示的资料，可点刷新重新读取。"
                })),
        )
    }
}
