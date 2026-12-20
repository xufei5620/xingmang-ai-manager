//! The tool and backup panels own their confirmation flows. Opening settings
//! never reads or writes a tool profile.
use super::*;

mod catalog;
mod controls;
mod network;
#[cfg(feature = "ui-tests")]
mod proof;
use catalog::{Entry, Group};
pub(super) use network::Network;
#[cfg(feature = "ui-tests")]
pub(super) use proof::exercise_network;

pub(super) struct Settings {
    group: Group,
    pub(super) network: Network,
    pub(super) active_route: xingmang_route_policy::Route,
    network_edits: network::Edits,
    input: Entity<InputState>,
    tabs: [FocusHandle; Group::ALL.len()],
    _changed: Subscription,
}

impl Settings {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let input = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索设置")
                .validate(|v, _| v.chars().count() <= 100)
        });
        let changed = cx.subscribe_in(&input, w, |s, _, event, _, c| {
            if matches!(event, InputEvent::Change) && s.nav.page() == Page::Settings {
                s.backups.leave();
                s.scrolls[Page::Settings as usize].scroll_to_item(0);
                c.notify();
            }
        });
        Self {
            group: Group::Appearance,
            network: Network::default(),
            active_route: Network::default().route(tools::realm()),
            network_edits: network::Edits::default(),
            tabs: std::array::from_fn(|_| cx.focus_handle()),
            input,
            _changed: changed,
        }
    }

    pub(super) fn composing(&self, cx: &App) -> bool {
        self.input.read(cx).is_composing()
    }

    pub(super) fn editing(&self, w: &Window, cx: &App) -> bool {
        self.input.read(cx).focus_handle(cx).is_focused(w)
    }
}

#[derive(Clone, Copy)]
pub(super) struct Colors(pub(super) bool);

impl Colors {
    pub(super) fn pick(self, light: u32, dark: u32) -> u32 {
        if self.0 { light } else { dark }
    }
    pub(super) fn text(self) -> u32 {
        self.pick(0x0d1f3a, 0xecedf0)
    }
    pub(super) fn detail(self) -> u32 {
        self.pick(0x46566e, 0xa9afba)
    }
    pub(super) fn panel(self) -> u32 {
        self.pick(0xffffff, 0x16181e)
    }
    pub(super) fn line(self) -> u32 {
        self.pick(0xe9ebef, 0x2a2b33)
    }
    pub(super) fn gold(self) -> u32 {
        self.pick(0x80591b, 0xeacf98)
    }
    pub(super) fn accent(self) -> u32 {
        self.pick(0xb8862f, 0xe3c285)
    }
    pub(super) fn soft(self) -> u32 {
        self.pick(0xf6edda, 0x383126)
    }
    pub(super) fn note(self, text: impl IntoElement) -> Div {
        div()
            .text_size(px(12.5))
            .line_height(px(19.))
            .text_color(rgb(self.detail()))
            .child(text)
    }
    pub(super) fn card(self) -> Div {
        stack()
            .w_full()
            .min_w_0()
            .rounded(px(12.))
            .border_1()
            .border_color(rgb(self.line()))
            .bg(rgb(self.panel()))
            .shadow(vec![
                BoxShadow::new(
                    px(0.),
                    px(1.),
                    rgba(self.pick(0x0d1f3a0a, 0x00000024)).into(),
                )
                .blur_radius(px(3.)),
            ])
    }
    pub(super) fn interactive(self, view: Stateful<Div>) -> Stateful<Div> {
        view.role(Role::Button)
            .text_size(px(13.))
            .text_color(rgb(self.text()))
            .hover(move |s| {
                s.bg(rgb(self.pick(0xeeeae2, 0x292b33)))
                    .text_color(rgb(self.text()))
            })
            .focus_visible(move |s| s.bg(rgb(self.soft())).text_color(rgb(self.gold())))
    }
    fn group_title(self, group: Group, searching: bool, cx: &Context<Desk>) -> Div {
        row()
            .gap(px(10.))
            .min_h(px(30.))
            .text_size(px(16.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(
                row()
                    .size(px(28.))
                    .rounded(px(8.))
                    .justify_center()
                    .bg(rgb(self.soft()))
                    .child(glyph(group.icon(), 15.).text_color(rgb(self.gold()))),
            )
            .when(!searching, |d| d.child(group.label()))
            .when(searching, |d| {
                d.child(
                    self.interactive(interactive(
                        ("settings-result", group as usize),
                        move |s, w, c| s.show_settings_group(group, w, c),
                        cx,
                    ))
                    .px(px(6.))
                    .h(px(28.))
                    .child(group.label())
                    .child(glyph(I::ChevronRight, 14.)),
                )
            })
    }
}

pub(super) fn label(text: impl IntoElement) -> Div {
    div()
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(14.))
        .line_height(px(21.))
        .child(text)
}

impl Desk {
    pub(super) fn guide_settings(
        &mut self,
        key: &'static str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(group) = Group::guide_target(key) else {
            return;
        };
        if self.nav.page() != Page::Guide
            || self.composing(cx)
            || self.drawer
            || self.command.active.is_some()
        {
            return;
        }
        self.visit(Page::Settings, w, cx);
        self.show_settings_group(group, w, cx);
    }

    pub(super) fn focus_settings_search(&self, w: &mut Window, cx: &mut Context<Self>) {
        self.settings.input.update(cx, |field, c| field.focus(w, c));
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn show_backup_settings(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        self.show_settings_group(Group::Backup, w, cx);
    }

    fn show_settings_group(&mut self, group: Group, w: &mut Window, cx: &mut Context<Self>) {
        if self.nav.page() != Page::Settings || self.settings.composing(cx) {
            return;
        }
        if self.settings.group != group {
            self.backups.leave();
            self.settings.group = group;
        }
        if !self.settings.input.read(cx).value().is_empty() {
            self.settings
                .input
                .update(cx, |field, c| field.set_value("", w, c));
        }
        self.scrolls[Page::Settings as usize].scroll_to_item(0);
        w.focus(&self.settings.tabs[group as usize], cx);
        cx.notify();
    }

    fn settings_nav(&self, width: f32, narrow: bool, searching: bool, cx: &Context<Self>) -> Div {
        let colors = Colors(self.light);
        let input = Styled::h(
            Input::new(&self.settings.input)
                .aria_label("搜索设置")
                .cleanable(true)
                .prefix(glyph(I::Search, 15.).text_color(rgb(colors.detail()))),
            px(34.),
        )
        .w_full()
        .font_family(FONT)
        .rounded(px(9.))
        .text_size(px(13.));
        let columns = if !narrow {
            1
        } else if width < 414. {
            2
        } else {
            4
        };
        let nav = stack()
            .gap(px(3.))
            .children(Group::ALL.chunks(columns).map(|items| {
                row()
                    .gap(px(4.))
                    .children(items.iter().copied().map(|group| {
                        let active = !searching && self.settings.group == group;
                        colors
                            .interactive(interactive(
                                ("settings-group", group as usize),
                                move |s, w, c| s.show_settings_group(group, w, c),
                                cx,
                            ))
                            .aria_label(if active {
                                format!("{}，已选择", group.label())
                            } else {
                                group.label().to_owned()
                            })
                            .track_focus(&self.settings.tabs[group as usize])
                            .on_key_down(cx.listener(move |s, e: &KeyDownEvent, w, c| {
                                if e.keystroke.modifiers == Modifiers::default()
                                    && let Some(next) =
                                        group.navigate(e.keystroke.key.as_str(), columns)
                                {
                                    s.show_settings_group(next, w, c);
                                    c.stop_propagation();
                                }
                            }))
                            .flex_1()
                            .min_w_0()
                            .h(px(35.))
                            .rounded(px(9.))
                            .gap(px(if narrow { 6. } else { 10. }))
                            .text_color(rgb(if active {
                                colors.text()
                            } else {
                                colors.detail()
                            }))
                            .when(active, |d| {
                                d.bg(rgb(colors.soft())).font_weight(FontWeight::SEMIBOLD)
                            })
                            .when(narrow, |d| d.justify_center())
                            .when(!narrow, |d| {
                                d.child(
                                    div()
                                        .w(px(3.))
                                        .h(px(15.))
                                        .rounded(px(2.))
                                        .when(active, |bar| bar.bg(rgb(colors.accent()))),
                                )
                            })
                            .child(glyph(group.icon(), 15.).text_color(rgb(if active {
                                colors.gold()
                            } else {
                                colors.detail()
                            })))
                            .child(group.label())
                    }))
            }));
        stack()
            .gap(px(if narrow { 9. } else { 14. }))
            .flex_shrink_0()
            .when(narrow, |d| d.w_full())
            .when(!narrow, |d| d.w(px(190.)))
            .child(input)
            .child(nav)
    }

    pub(super) fn settings_page(&self, width: f32, cx: &Context<Self>) -> Div {
        let colors = Colors(self.light);
        let value = self.settings.input.read(cx).value();
        let query = value.trim();
        let searching = !query.is_empty();
        let narrow = width < 728.;
        let panel_width = if narrow { width } else { width - 218. };
        let mut content = stack().w_full().min_w_0().gap(px(14.));
        let mut count = 0;
        for group in Group::ALL {
            if !searching && self.settings.group != group {
                continue;
            }
            let entries = group
                .entries()
                .iter()
                .copied()
                .filter(|item| item.matches(group, query))
                .collect::<Vec<_>>();
            if entries.is_empty() {
                continue;
            }
            count += entries.len();
            content = content.child(colors.group_title(group, searching, cx));
            let mut card: Option<Div> = None;
            for entry in entries {
                if matches!(entry, Entry::Backups | Entry::Motion)
                    && let Some(previous) = card.take()
                {
                    content = content.child(previous);
                }
                if entry == Entry::Backups {
                    content = content.child(self.settings_entry(entry, panel_width, cx));
                    continue;
                }
                if entry == Entry::Motion && !searching {
                    content = content.child(
                        row()
                            .gap(px(7.))
                            .px(px(4.))
                            .pt(px(4.))
                            .child(
                                div()
                                    .w(px(3.))
                                    .h(px(11.))
                                    .rounded(px(2.))
                                    .bg(rgb(colors.accent())),
                            )
                            .child(colors.note("辅助与显示").font_weight(FontWeight::SEMIBOLD)),
                    );
                }
                let block = match card.take() {
                    Some(block) => block.child(rule().bg(rgb(colors.line()))),
                    None => colors.card(),
                };
                card = Some(block.child(self.settings_entry(entry, panel_width, cx)));
            }
            content = content.children(card);
        }
        if count == 0 {
            content = content.child(
                colors
                    .card()
                    .items_center()
                    .p(px(32.))
                    .gap(px(9.))
                    .child(glyph(I::Search, 22.).text_color(rgb(colors.detail())))
                    .child(label("未找到相关设置"))
                    .child(colors.note("请尝试其他关键词，如「主题」「备份」「快捷键」。")),
            );
        }
        let panel = stack()
            .gap(px(14.))
            .min_w_0()
            .when(narrow, |d| d.w_full())
            .when(!narrow, |d| d.flex_1())
            .when(searching && count > 0, |d| {
                d.child(colors.note(format!("找到 {count} 项设置")))
            })
            .child(content);
        stack()
            .gap(px(24.))
            .text_color(rgb(colors.text()))
            .bg(rgb(colors.pick(0xfbf9f6, NIGHT)))
            .child(
                stack()
                    .gap(px(5.))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(24.))
                            .child("设置"),
                    )
                    .child(colors.note("调整外观、网络连接和工具偏好。")),
            )
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(if narrow { 16. } else { 28. }))
                    .when(narrow, |d| d.flex_col())
                    .child(self.settings_nav(width, narrow, searching, cx))
                    .child(panel),
            )
    }
}
