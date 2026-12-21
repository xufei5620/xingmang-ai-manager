//! The history API paginates by keyword. Category and status are a view
//! of this page only, never a claim about orders on another page.
use super::super::view::AccountTheme;
use super::*;
use xingmang_account_service::orders::Kind;

#[derive(Clone, Copy)]
enum Choice {
    Category(Option<Kind>),
    Status(Option<Status>),
}

const CATEGORIES: usize = 3;
const CHOICES: [(Choice, &str); 9] = [
    (Choice::Category(None), "全部类型"),
    (Choice::Category(Some(Kind::Topup)), "充值"),
    (Choice::Category(Some(Kind::Subscription)), "订阅"),
    (Choice::Status(None), "全部状态"),
    (Choice::Status(Some(Status::Pending)), "等待支付"),
    (Choice::Status(Some(Status::Success)), "已到账"),
    (Choice::Status(Some(Status::Failed)), "支付失败"),
    (Choice::Status(Some(Status::Expired)), "已超时"),
    (Choice::Status(Some(Status::Unknown)), "待确认"),
];

#[derive(Default)]
pub(super) struct Filters {
    category: Option<Kind>,
    status: Option<Status>,
}

impl Filters {
    pub(super) fn includes(&self, row: &Order) -> bool {
        self.category.is_none_or(|kind| kind == row.kind)
            && self.status.is_none_or(|status| status == row.status)
    }

    fn selected(&self, choice: Choice) -> bool {
        match choice {
            Choice::Category(kind) => self.category == kind,
            Choice::Status(status) => self.status == status,
        }
    }

    pub(super) fn select(&mut self, index: usize) -> bool {
        match CHOICES.get(index) {
            Some((Choice::Category(kind), _)) => self.category = *kind,
            Some((Choice::Status(status), _)) => self.status = *status,
            None => return false,
        }
        true
    }
}

pub(super) type Handles = [FocusHandle; CHOICES.len()];

fn navigate(index: usize, key: &str) -> Option<usize> {
    let (start, end) = match CHOICES.get(index)?.0 {
        Choice::Category(_) => (0, CATEGORIES - 1),
        Choice::Status(_) => (CATEGORIES, CHOICES.len() - 1),
    };
    match key {
        "home" => Some(start),
        "end" => Some(end),
        "left" | "up" => Some(if index == start { end } else { index - 1 }),
        "right" | "down" => Some(if index == end { start } else { index + 1 }),
        _ => None,
    }
}

impl Desk {
    pub(super) fn order_filters(&self, search: &Search, cx: &Context<Self>) -> Div {
        let style = AccountTheme::new(self.light);
        let filters = &self.account.orders.filters;
        let mut bar = row()
            .w_full()
            .min_w_0()
            .flex_wrap()
            .gap(px(8.))
            .child(style.note("筛选本页"));
        for indices in [0..CATEGORIES, CATEGORIES..CHOICES.len()] {
            let mut group = style.segments().min_w_0().flex_wrap();
            for index in indices {
                let (choice, label) = CHOICES[index];
                let selected = filters.selected(choice);
                let button = self
                    .account_action(
                        ("orders-filter", index),
                        Do::Orders(Action::Filter(index)),
                        cx,
                    )
                    .aria_label(format!("筛选本页，{label}"))
                    .track_focus(&search.controls[index])
                    .tab_stop(selected)
                    .on_key_down(cx.listener(move |desk, e: &KeyDownEvent, w, c| {
                        if e.keystroke.modifiers == Modifiers::default()
                            && !e.is_held
                            && let Some(next) = navigate(index, &e.keystroke.key)
                        {
                            desk.account_do(Do::Orders(Action::Filter(next)), w, c);
                            c.stop_propagation();
                        }
                    }));
                group = group.child(style.segment(button, selected).px(px(8.)).child(label));
            }
            bar = bar.child(group);
        }
        bar
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_navigation_wraps_within_its_own_group() {
        assert_eq!(navigate(0, "left"), Some(2));
        assert_eq!(navigate(2, "right"), Some(0));
        assert_eq!(navigate(3, "up"), Some(8));
        assert_eq!(navigate(8, "down"), Some(3));
        assert_eq!(navigate(4, "home"), Some(3));
        assert_eq!(navigate(5, "end"), Some(8));
        assert_eq!(navigate(9, "right"), None);
        assert_eq!(navigate(5, "escape"), None);
    }
}
