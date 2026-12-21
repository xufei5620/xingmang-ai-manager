//! Price search and group selection, adapted to the account panel's command
//! routing so keyboard, pointer, IME and the offline harness share one path.
use super::super::view::{AccountTheme, panel};
use super::*;

impl Desk {
    pub(super) fn price_filters(
        &self,
        data: &PriceList,
        search: &Entity<InputState>,
        width: f32,
        cx: &Context<Self>,
    ) -> Div {
        let state = &self.account.prices;
        let style = AccountTheme::new(self.light);
        let narrow = width < 760.;
        let input = Styled::h(
            Input::new(search)
                .aria_label("搜索模型或分组")
                .cleanable(true)
                .prefix(glyph(I::Search, 15.).text_color(rgb(style.detail))),
            px(35.),
        )
        .font_family(FONT)
        .text_size(px(13.))
        .rounded(px(7.))
        .text_color(rgb(style.text))
        .border_1()
        .border_color(rgb(style.border))
        .bg(rgb(style.pick(0xffffff, 0x101116)))
        .when(narrow, |d| d.w_full())
        .when(!narrow, |d| d.w(px(240.)));
        let mut bar = row()
            .w_full()
            .min_w_0()
            .flex_wrap()
            .gap(px(8.))
            .child(input);
        let groups = data.groups();
        let rows = data.rows();
        let label = |name: &str| {
            rows.iter()
                .find(|r| r.group == name)
                .map_or_else(|| name.to_owned(), |r| format!("{name} · ×{}", r.ratio))
        };
        let selected = state.group.as_deref();
        if groups.len() > 1 {
            let current = selected.map_or_else(|| "全部分组".to_owned(), label);
            bar = bar.child(
                self.account_action("prices-groups", Do::Prices(Action::Groups), cx)
                    .aria_label(format!("按分组筛选，当前为{current}"))
                    .aria_expanded(state.groups_open)
                    .h(px(35.))
                    .px(px(11.))
                    .max_w(px(240.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(rgb(if state.groups_open || selected.is_some() {
                        style.accent
                    } else {
                        style.border
                    }))
                    .bg(rgb(if selected.is_some() {
                        style.soft
                    } else {
                        style.panel
                    }))
                    .text_size(px(13.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(if selected.is_some() {
                        style.accent
                    } else {
                        style.text
                    }))
                    .child(div().min_w_0().truncate().child(current))
                    .child(
                        glyph(I::ChevronDown, 14.)
                            .flex_shrink_0()
                            .text_color(rgb(style.detail)),
                    ),
            );
        } else if let [only] = groups {
            bar = bar.child(badge(label(only), style.info).max_w(px(240.)).truncate());
        }
        if selected.is_some() || !state.query(cx).is_empty() {
            bar = bar.child(style.button(
                self.account_action("prices-clear", Do::Prices(Action::Clear), cx),
                I::X,
                "清除筛选",
                false,
            ));
        }

        let mut root = stack().w_full().min_w_0().gap(px(10.)).child(bar);
        if !state.groups_open || groups.len() <= 1 {
            return root;
        }
        let mut chips = style.segments().w_full().flex_wrap().gap(px(4.)).child(
            style
                .segment(
                    self.account_action("prices-all", Do::Prices(Action::Group(None)), cx),
                    selected.is_none(),
                )
                .child("全部分组"),
        );
        for (i, group) in groups.iter().enumerate() {
            let picked = selected == Some(group.as_str());
            let button =
                self.account_action(("prices-group", i), Do::Prices(Action::Group(Some(i))), cx);
            let name = label(group);
            chips = chips.child(
                style
                    .segment(button, picked)
                    .aria_label(name.clone())
                    .max_w(px(248.))
                    .gap(px(6.))
                    .child(div().min_w_0().truncate().child(group.clone()))
                    .when_some(rows.iter().find(|r| r.group == *group), |d, r| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .max_w(px(80.))
                                .truncate()
                                .text_size(px(11.5))
                                .text_color(rgb(if picked { style.accent } else { style.muted }))
                                .child(format!("×{}", r.ratio)),
                        )
                    })
                    .tooltip(move |w, c| Tooltip::new(name.clone()).build(w, c)),
            );
        }
        let current = groups.iter().position(|g| Some(g.as_str()) == selected);
        let count = groups.len();
        root = root.child(
            panel(style)
                .id("prices-group-panel")
                .p(px(10.))
                .child(chips)
                .when_some(state.group_focus.as_ref(), |d, handle| {
                    d.track_focus(handle)
                })
                .on_key_down(cx.listener(move |desk, event: &KeyDownEvent, w, c| {
                    if event.keystroke.modifiers == Modifiers::default()
                        && let Some(index) = group_key(&event.keystroke.key, current, count)
                    {
                        desk.account_do(Do::Prices(Action::Group(index)), w, c);
                        c.stop_propagation();
                    }
                })),
        );
        root
    }
}

// Slot zero is “all groups”. Return None for unhandled keys so the desk
// can continue routing normal shortcuts.
fn group_key(key: &str, current: Option<usize>, count: usize) -> Option<Option<usize>> {
    let slot = current.map_or(0, |i| i + 1);
    let total = count + 1;
    let next = match key {
        "left" | "arrowleft" => (slot + count) % total,
        "right" | "arrowright" => (slot + 1) % total,
        "home" => 0,
        "end" => count,
        _ => return None,
    };
    Some(next.checked_sub(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_navigation_includes_all_groups_and_wraps_at_both_ends() {
        assert_eq!(group_key("left", None, 3), Some(Some(2)));
        assert_eq!(group_key("right", Some(2), 3), Some(None));
        assert_eq!(group_key("right", None, 3), Some(Some(0)));
        assert_eq!(group_key("home", Some(2), 3), Some(None));
        assert_eq!(group_key("end", Some(0), 3), Some(Some(2)));
        assert_eq!(group_key("a", Some(2), 3), None);
    }
}
