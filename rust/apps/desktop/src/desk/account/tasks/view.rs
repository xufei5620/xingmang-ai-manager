use super::super::view::{AccountTheme, panel};
use super::*;
use xingmang_billing_core::usage::usage_cost_text;

mod detail;
mod form;

impl Desk {
    pub(in crate::desk::account) fn tasks_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let palette = AccountTheme::new(self.light);
        let state = &self.account.tasks;
        let empty = |label: &'static str| {
            panel(palette)
                .p(px(24.))
                .gap(px(12.))
                .child(palette.note(label))
        };
        let Some(owner) = self.account.profile().map(|p| p.account) else {
            return empty("登录已过期，请重新登录。");
        };
        if let Some(form) = &state.editor {
            return form.render(self, width, cx);
        }
        if state.pending.is_some() {
            return empty("正在读取生成任务…");
        }
        if state.failed.is_some() {
            return empty("未能读取生成任务，可按原条件重新查询。").child(row().child(
                palette.button(
                    self.account_action("tasks-retry", Do::Tasks(Action::Retry), cx),
                    I::RefreshCw,
                    "重新加载",
                    true,
                ),
            ));
        }
        let Some(data) = state.loaded(owner) else {
            return empty("暂无可显示的生成任务。");
        };
        if let Some(task) = state.selected(owner) {
            return self.task_detail(task, data, width, cx);
        }

        let filtered = data.filters != Filters::default();
        let mut header = row()
            .flex_wrap()
            .gap(px(9.))
            .child(palette.title(format!("{} 项任务", data.total)))
            .child(gap());
        if filtered {
            header = header.child(
                self.account_action("tasks-clear", Do::Tasks(Action::Reset), cx)
                    .h(px(34.))
                    .px(px(6.))
                    .text_size(px(13.))
                    .text_color(rgb(palette.accent))
                    .child("清除筛选"),
            );
        }
        for (id, action, icon, label) in [
            ("tasks-filter", Action::Filters, I::ListFilter, "筛选"),
            ("tasks-refresh", Action::Refresh, I::RefreshCw, "刷新"),
        ] {
            header = header.child(palette.button(
                self.account_action(id, Do::Tasks(action), cx),
                icon,
                label,
                false,
            ));
        }
        let mut body = stack().min_w_0().gap(px(11.)).child(header);
        if filtered {
            body = body.child(palette.note(filter_text(&data.filters)).truncate());
        }
        body = body
            .child(quick_status(self, data, palette, cx))
            .child(self.task_pager(data, cx));
        if data.tasks.is_empty() {
            return body.child(empty(if data.page > 1 {
                "本页暂无生成任务，请返回上一页。"
            } else if filtered {
                "没有符合筛选条件的任务，请调整或清除筛选。"
            } else {
                "暂无生成任务。"
            }));
        }
        body.child(table(self, data, width < 850., palette, cx))
    }

    fn task_pager(&self, data: &TaskPage, cx: &Context<Self>) -> Div {
        let palette = AccountTheme::new(self.light);
        let pages = data.total.div_ceil(data.page_size).max(1);
        let mut sizes = palette.segments();
        for n in [10, 20, 50, 100] {
            let button = self
                .account_action(("tasks-size", n as usize), Do::Tasks(Action::Size(n)), cx)
                .aria_label(format!("每页 {n} 项任务"));
            sizes = sizes.child(
                palette
                    .segment(button, data.page_size == n)
                    .child(n.to_string()),
            );
        }
        let turn = |id: &'static str, page, label: &'static str, icon| {
            self.account_action(id, Do::Tasks(Action::Page(page)), cx)
                .size(px(30.))
                .justify_center()
                .aria_label(label)
                .child(glyph(icon, 17.))
        };
        row()
            .gap(px(7.))
            .flex_wrap()
            .child(palette.note("每页"))
            .child(sizes)
            .child(gap())
            .when(data.page > 1, |r| {
                r.child(turn("tasks-prev", data.page - 1, "上一页", I::ChevronLeft))
            })
            .child(palette.note(format!("{} / {pages}", data.page)))
            .when(data.page < pages.min(1_000_000), |r| {
                r.child(turn("tasks-next", data.page + 1, "下一页", I::ChevronRight))
            })
    }
}

fn quick_status(desk: &Desk, data: &TaskPage, style: AccountTheme, cx: &Context<Desk>) -> Div {
    let mut strip = style.segments().flex_wrap();
    for (index, (code, label)) in editor::STATUSES.into_iter().enumerate() {
        let button = desk.account_action(
            ("tasks-quick", index),
            Do::Tasks(Action::QuickStatus(index)),
            cx,
        );
        strip = strip.child(
            style
                .segment(button, data.filters.status == code)
                .child(label),
        );
    }
    strip
}

fn table(
    desk: &Desk,
    page: &TaskPage,
    compact: bool,
    style: AccountTheme,
    cx: &Context<Desk>,
) -> Div {
    let mut box_el = panel(style).overflow_hidden();
    if !compact {
        box_el = box_el.child(
            row()
                .px(px(14.))
                .h(px(36.))
                .gap(px(10.))
                .bg(rgb(style.well))
                .child(style.note("任务").flex_1().min_w_0())
                .child(style.note("模型").flex_1().min_w_0())
                .child(style.note("动作").w(px(110.)).flex_shrink_0())
                .child(style.note("状态").w(px(124.)).flex_shrink_0())
                .child(
                    style
                        .note("消耗（美元）")
                        .w(px(108.))
                        .text_right()
                        .flex_shrink_0(),
                )
                .child(div().w(px(14.)).flex_shrink_0()),
        );
    }
    for (i, r) in page.tasks.iter().enumerate() {
        if !compact || i > 0 {
            box_el = box_el.child(style.divider());
        }
        let task = present(&r.task_id);
        let act = present(&r.action);
        let chip = row()
            .gap(px(6.))
            .min_w_0()
            .child(state_badge(style, r))
            .child(style.note(r.progress.clone()).min_w_0().truncate());
        let arrow = glyph(I::ChevronRight, 14.).text_color(rgb(style.muted));
        let item = desk
            .account_action(("tasks-row", i), Do::Tasks(Action::Detail(r.id)), cx)
            .aria_label(format!(
                "任务 {task}，{}，{}，查看详情",
                task_model(r),
                r.status_label()
            ))
            .hover(|d| d.bg(rgb(style.well)))
            .w_full()
            .px(px(14.))
            .rounded_none()
            .text_size(px(13.));
        let item = if compact {
            item.py(px(10.)).child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .child(
                        row()
                            .min_w_0()
                            .gap(px(8.))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .font_weight(FontWeight::MEDIUM)
                                    .child(task),
                            )
                            .child(chip.max_w(px(130.)))
                            .child(arrow),
                    )
                    .child(
                        row()
                            .min_w_0()
                            .gap(px(8.))
                            .child(
                                style
                                    .note(format!("{} · {act}", task_model(r)))
                                    .flex_1()
                                    .min_w_0()
                                    .truncate(),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .text_right()
                                    .child(usage_cost_text(r.cost)),
                            ),
                    ),
            )
        } else {
            item.h(px(43.))
                .gap(px(10.))
                .child(div().flex_1().min_w_0().truncate().child(task))
                .child(div().flex_1().min_w_0().truncate().child(task_model(r)))
                .child(style.note(act).w(px(110.)).truncate().flex_shrink_0())
                .child(row().w(px(124.)).flex_shrink_0().child(chip))
                .child(
                    div()
                        .text_right()
                        .w(px(108.))
                        .truncate()
                        .flex_shrink_0()
                        .child(usage_cost_text(r.cost)),
                )
                .child(arrow)
        };
        box_el = box_el.child(item);
    }
    box_el
}

fn filter_text(filters: &Filters) -> String {
    let status = editor::STATUSES
        .iter()
        .find(|(code, _)| *code == filters.status)
        .filter(|(code, _)| !code.is_empty())
        .map_or("", |(_, label)| *label);
    [
        ("从", filters.start.replace('T', " ")),
        ("至", filters.end.replace('T', " ")),
        ("平台", filters.platform.clone()),
        ("任务", filters.task_id.clone()),
        ("状态", status.to_owned()),
        ("动作", filters.action.clone()),
    ]
    .iter()
    .filter(|(_, value)| !value.is_empty())
    .map(|(label, value)| format!("{label} {value}"))
    .collect::<Vec<_>>()
    .join("  ·  ")
}

fn present(value: &str) -> String {
    if value.is_empty() { "—" } else { value }.to_owned()
}

fn task_model(task: &GenerationTask) -> String {
    present(if task.origin_model_name.is_empty() {
        &task.platform
    } else {
        &task.origin_model_name
    })
}

fn state_badge(palette: AccountTheme, task: &GenerationTask) -> Div {
    let color = match task.status.as_str() {
        "SUCCESS" => palette.ok,
        "FAILURE" => palette.bad,
        "IN_PROGRESS" => palette.accent,
        _ => palette.detail,
    };
    badge(task.status_label(), color)
}
