use super::*;

impl Desk {
    pub(super) fn task_detail(
        &self,
        task: &GenerationTask,
        data: &TaskPage,
        width: f32,
        cx: &Context<Self>,
    ) -> Div {
        let palette = AccountTheme::new(self.light);
        let local = |stamp: Option<i64>| {
            stamp
                .and_then(|t| data.clock.local_time(t))
                .unwrap_or_else(|| "—".to_owned())
        };
        let header = row()
            .gap(px(10.))
            .flex_wrap()
            .child(palette.title("任务详情"))
            .child(state_badge(palette, task))
            .child(palette.note(task.progress.clone()))
            .child(gap())
            .child(palette.button(
                self.account_action("tasks-close", Do::Tasks(Action::Close), cx),
                I::ChevronLeft,
                "返回列表",
                false,
            ));
        let compact = width < 620.;
        let mut panel = panel(palette)
            .p(px(17.))
            .gap(px(11.))
            .child(header)
            .child(palette.divider());
        for (name, value) in [
            ("任务编号", present(&task.task_id)),
            ("模型", task_model(task)),
            ("平台", present(&task.platform)),
            ("动作", present(&task.action)),
            ("创建时间", local(task.submit_at)),
            ("开始时间", local(task.start_at)),
            ("完成时间", local(task.finish_at)),
            ("消耗（美元）", usage_cost_text(task.cost)),
            (
                "失败原因",
                if task.fail_reason.is_empty() {
                    "无".into()
                } else {
                    task.fail_reason.clone()
                },
            ),
            ("结果链接", result_preview(&task.result_url)),
        ] {
            let color =
                if name == "失败原因" && task.status == "FAILURE" && !task.fail_reason.is_empty()
                {
                    palette.bad
                } else {
                    palette.text
                };
            panel = panel.child(fact(palette, compact, name, wrapped(&value, width), color));
        }
        let mut controls = row().gap(px(10.)).flex_wrap();
        if !task.task_id.is_empty() {
            controls = controls.child(palette.button(
                self.account_action("tasks-copy-id", Do::Tasks(Action::CopyId(task.id)), cx),
                I::Copy,
                "复制任务编号",
                false,
            ));
        }
        if !task.result_url.is_empty() {
            controls = controls.child(palette.button(
                self.account_action(
                    "tasks-copy-result",
                    Do::Tasks(Action::CopyResult(task.id)),
                    cx,
                ),
                I::Copy,
                "复制结果链接",
                true,
            ));
        }
        if task.task_id.is_empty() && task.result_url.is_empty() {
            panel
        } else {
            panel.child(palette.divider()).child(controls)
        }
    }
}

fn fact(style: AccountTheme, compact: bool, label: &'static str, value: String, color: u32) -> Div {
    let val = div()
        .min_w_0()
        .text_size(px(14.))
        .line_height(px(20.))
        .text_color(rgb(color))
        .child(value);
    if compact {
        stack()
            .w_full()
            .min_w_0()
            .gap(px(2.))
            .child(style.note(label))
            .child(val.w_full())
    } else {
        row()
            .items_start()
            .min_w_0()
            .gap(px(10.))
            .line_height(px(20.))
            .child(style.note(label).w(px(102.)).flex_shrink_0())
            .child(val.flex_1())
    }
}

// A signed link may include private query values. They belong only in the
// explicit clipboard operation, never in screenshots or activity notices.
fn result_preview(value: &str) -> String {
    if value.is_empty() {
        return "无".to_owned();
    }
    match value.split_once(['?', '#']) {
        Some((visible, _)) => format!("{visible}…（已隐藏参数）"),
        None => value.to_owned(),
    }
}

fn wrapped(value: &str, width: f32) -> String {
    let limit = ((width - if width < 620. { 88. } else { 200. }) / 14.).max(12.) as usize;
    let mut display = String::with_capacity(value.len());
    for (i, ch) in value.chars().enumerate() {
        if i > 0 && i.is_multiple_of(limit) {
            display.push('\n');
        }
        display.push(ch);
    }
    display
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_parameters_do_not_enter_visible_text() {
        let url = "https://results.example.test/picture?signature=private#note";
        assert_eq!(
            result_preview(url),
            "https://results.example.test/picture…（已隐藏参数）"
        );
        assert!(!result_preview("https://example.test/#secret").contains("secret"));
        assert_eq!(result_preview(""), "无");
        let value = "星图".repeat(48);
        assert_eq!(wrapped(&value, 400.).replace('\n', ""), value);
    }
}
