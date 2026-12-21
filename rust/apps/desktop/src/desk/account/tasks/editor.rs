use super::*;

pub(super) const STATUSES: [(&str, &str); 8] = [
    ("", "全部状态"),
    ("NOT_START", "尚未开始"),
    ("SUBMITTED", "已提交"),
    ("QUEUED", "排队中"),
    ("IN_PROGRESS", "处理中"),
    ("SUCCESS", "已完成"),
    ("FAILURE", "失败"),
    ("UNKNOWN", "待确认"),
];

pub(super) struct Editor {
    pub start: Entity<InputState>,
    pub end: Entity<InputState>,
    pub platform: Entity<InputState>,
    pub task_id: Entity<InputState>,
    pub action: Entity<InputState>,
    pub status: usize,
    _listeners: Vec<Subscription>,
}

fn local_filter(value: &str) -> String {
    let value = value.trim();
    if value.len() == 16 && value.as_bytes().get(10) == Some(&b' ') {
        format!("{}T{}", &value[..10], &value[11..])
    } else {
        value.to_owned()
    }
}

impl Editor {
    pub(super) fn new(filters: Filters, w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let mut listeners = Vec::new();
        let mut field = |hint: &'static str, initial: String, limit: usize| {
            let input = cx.new(|c| {
                let mut field = InputState::new(w, c)
                    .placeholder(hint)
                    .validate(move |s, _| {
                        s.encode_utf16().take(limit + 1).count() <= limit
                            && !s.chars().any(char::is_control)
                    });
                field.set_value(initial, w, c);
                field
            });
            listeners.push(cx.subscribe_in(&input, w, |desk, input, event, w, c| {
                let a = &desk.account;
                if a.page == Screen::Billing
                    && a.tasks.active
                    && a.tasks.pending.is_none()
                    && a.tasks
                        .editor
                        .as_ref()
                        .is_some_and(|form| form.fields().contains(&input))
                    && matches!(event, InputEvent::PressEnter { .. })
                    && !input.read(c).is_composing()
                {
                    desk.account_do(Do::Tasks(Action::Apply), w, c);
                }
            }));
            input
        };
        Self {
            start: field("YYYY-MM-DD HH:MM", filters.start.replace('T', " "), 16),
            end: field("YYYY-MM-DD HH:MM", filters.end.replace('T', " "), 16),
            platform: field("输入平台名称", filters.platform, 64),
            task_id: field("输入完整任务编号", filters.task_id, 256),
            action: field("输入动作名称", filters.action, 64),
            status: STATUSES
                .iter()
                .position(|(code, _)| *code == filters.status)
                .unwrap_or(0),
            _listeners: listeners,
        }
    }

    fn fields(&self) -> [&Entity<InputState>; 5] {
        [
            &self.start,
            &self.end,
            &self.platform,
            &self.task_id,
            &self.action,
        ]
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.fields().iter().any(|f| f.read(cx).is_composing())
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.fields()
            .iter()
            .any(|f| f.read(cx).focus_handle(cx).is_focused(w))
    }

    pub(super) fn choose_status(&mut self, index: usize) {
        if index < STATUSES.len() {
            self.status = index;
        }
    }

    pub(super) fn read(&self, cx: &App) -> Filters {
        Filters {
            start: local_filter(&self.start.read(cx).value()),
            end: local_filter(&self.end.read(cx).value()),
            platform: self.platform.read(cx).value().to_string(),
            task_id: self.task_id.read(cx).value().to_string(),
            action: self.action.read(cx).value().to_string(),
            status: STATUSES[self.status].0.to_owned(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_display_round_trips_dates_and_preserves_invalid_input_for_validation() {
        assert_eq!(local_filter(" 2026-12-21 "), "2026-12-21");
        assert_eq!(local_filter("2026-12-21 16:29"), "2026-12-21T16:29");
        assert_eq!(local_filter("2026-12-21T16:29"), "2026-12-21T16:29");
        assert_eq!(local_filter("12 月 21 日"), "12 月 21 日");
        assert_eq!(local_filter("无效无效无效"), "无效无效无效");
    }
}
