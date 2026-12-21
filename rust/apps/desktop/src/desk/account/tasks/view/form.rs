use super::*;

impl editor::Editor {
    pub(super) fn render(&self, desk: &Desk, width: f32, cx: &Context<Desk>) -> Div {
        let palette = AccountTheme::new(desk.light);
        let state = &desk.account.tasks;
        let busy = state.pending.is_some();
        let button = |id: &'static str, action| desk.account_action(id, Do::Tasks(action), cx);
        let field = |label: &'static str, input: &Entity<InputState>| {
            let input = Styled::h(
                Input::new(input)
                    .aria_label(label)
                    .disabled(busy)
                    .cleanable(true),
                px(35.),
            )
            .w_full()
            .font_family(FONT)
            .text_size(px(13.))
            .rounded(px(7.))
            .text_color(rgb(palette.text))
            .border_1()
            .border_color(rgb(palette.border))
            .bg(rgb(palette.pick(0xffffff, 0x101116)));
            stack()
                .min_w_0()
                .flex_1()
                .gap(px(5.))
                .child(palette.note(label))
                .child(input)
        };
        let mut statuses = palette.segments().flex_wrap().gap(px(3.));
        for (index, (_, label)) in editor::STATUSES.into_iter().enumerate() {
            let chip = desk.account_action(
                ("tasks-status", index),
                Do::Tasks(Action::Status(index)),
                cx,
            );
            statuses = statuses.child(palette.segment(chip, self.status == index).child(label));
        }
        let mut form = panel(palette)
            .p(px(17.))
            .gap(px(13.))
            .child(
                row()
                    .gap(px(8.))
                    .child(palette.title("筛选生成任务"))
                    .child(gap())
                    .child(palette.button(
                        button("tasks-cancel", Action::Close),
                        I::ChevronLeft,
                        "返回列表",
                        false,
                    )),
            )
            .child(palette.note("按本机时间查询。只填日期时包含结束当天，留空不限。"))
            .child(
                stack()
                    .gap(px(5.))
                    .child(palette.note("状态"))
                    .child(statuses),
            );
        let pair = |first: Div, second: Div| {
            if width < 720. {
                stack()
                    .gap(px(12.))
                    .child(first.flex_none())
                    .child(second.flex_none())
            } else {
                row().gap(px(14.)).child(first).child(second)
            }
        };
        form = form
            .child(pair(
                field("开始时间", &self.start),
                field("结束时间", &self.end),
            ))
            .child(pair(
                field("平台", &self.platform),
                field("动作", &self.action),
            ))
            .child(field("任务编号", &self.task_id).flex_none())
            .child(palette.divider());
        if busy {
            return form.child(palette.note("正在查询…"));
        }
        let mut controls = row()
            .gap(px(9.))
            .flex_wrap()
            .child(gap())
            .child(palette.button(
                button("tasks-reset", Action::Reset),
                I::RotateCcw,
                "重置",
                false,
            ));
        if state
            .failed
            .as_ref()
            .is_some_and(|(_, error)| *error != Failure::InvalidUsageFilter)
        {
            controls = controls.child(palette.button(
                button("tasks-retry", Action::Retry),
                I::RefreshCw,
                "重试上次查询",
                false,
            ));
        }
        form.child(controls.child(palette.button(
            button("tasks-apply", Action::Apply),
            I::Search,
            "应用筛选",
            true,
        )))
    }
}
