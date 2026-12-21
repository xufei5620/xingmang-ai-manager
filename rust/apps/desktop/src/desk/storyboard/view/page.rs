//! The two panes scroll independently on large windows. A narrow workbench
//! swaps the list for the selected shot instead of squeezing both columns.
use super::*;
use review::Request;

#[derive(Clone, Copy)]
pub(super) struct Layout {
    pub(super) width: f32,
    pub(super) split: bool,
    pub(super) short: bool,
    pub(super) rail: f32,
    margin: f32,
}

impl Layout {
    fn new(width: f32, height: f32) -> Self {
        let pad = if width < 600. { 12. } else { 20. };
        let content = (width - 2. * pad).clamp(1., 1160.);
        let split = content >= 792.;
        let rail = if split {
            (0.335 * content).clamp(272., 342.)
        } else {
            content
        };
        Self {
            width: content,
            split,
            short: height < 650.,
            rail,
            margin: ((width - content) / 2.).max(0.),
        }
    }
}

pub(super) fn card(p: Palette) -> Div {
    stack()
        .w_full()
        .min_w_0()
        .flex_shrink_0()
        .gap(px(10.))
        .rounded(px(14.))
        .border_1()
        .border_color(rgb(p.line))
        .bg(rgb(p.panel))
        .p(px(14.))
}

pub(super) fn disabled(p: Palette, label: impl IntoElement) -> Div {
    row()
        .h(px(30.))
        .flex_shrink_0()
        .px(px(10.))
        .rounded(px(8.))
        .text_size(px(12.5))
        .text_color(rgb(p.muted))
        .bg(rgb(p.hover))
        .child(label)
}

pub(super) fn line() -> Div {
    row()
        .w_full()
        .min_w_0()
        .flex_shrink_0()
        .flex_wrap()
        .gap(px(6.))
}

pub(super) fn choice(p: Palette, button: Stateful<Div>, active: bool) -> Stateful<Div> {
    button
        .aria_selected(active)
        .px(px(7.))
        .rounded(px(7.))
        .border_1()
        .border_color(rgb(if active { p.user_line } else { p.line }))
        .bg(rgb(if active { p.soft } else { p.panel }))
        .text_color(rgb(if active { p.accent } else { p.detail }))
        .when(active, |b| b.font_weight(FontWeight::SEMIBOLD))
}

impl Desk {
    fn story_header(&self, layout: Layout, p: Palette, cx: &Context<Self>) -> Div {
        let s = &self.storyboard;
        let narrow = layout.width < 560.;
        let mut h = row()
            .w_full()
            .flex_shrink_0()
            .min_w_0()
            .gap(px(6.))
            .px(px(layout.margin))
            .py(px(9.))
            .border_b_1()
            .border_color(rgb(p.line))
            .child(
                self.story_button(p, "story-back", "返回创作", Self::leave_story, cx)
                    .child(glyph(I::ArrowLeft, 16.))
                    .when(!narrow, |b| b.child("返回创作")),
            )
            .when(!narrow, |v| {
                v.child(glyph(I::Clapperboard, 16.).text_color(rgb(p.accent)))
            })
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(
                        s.item
                            .as_ref()
                            .map(Item::display_name)
                            .unwrap_or_else(|| "分镜工作台".into()),
                    ),
            );
        if s.offline() && !narrow {
            h = h.child(badge("离线练习", p.accent));
        }
        if !s.supported() {
            return h;
        }
        if s.can_switch() {
            let running = s.background_count();
            let title = if running > 0 && !narrow {
                format!("工程库 · 后台 {running}")
            } else {
                "工程库".to_owned()
            };
            h = h.child(
                self.story_button(
                    p,
                    "story-library",
                    "我的工程",
                    |s, w, c| s.pick_story(Picker::Gallery, w, c),
                    cx,
                )
                .child(title),
            );
        }
        if s.can_stop() {
            return h.child(
                self.story_button(
                    p.danger(),
                    "story-stop",
                    "停止",
                    |s, w, c| {
                        if s.storyboard.can_stop() {
                            s.story_action(Action::Stop, w, c);
                        }
                    },
                    cx,
                )
                .child(glyph(I::Square, 13.))
                .child("停止"),
            );
        }
        if s.busy() {
            return h.child(p.note(s.status()).max_w(px(160.)).truncate());
        }
        if s.item.is_none() {
            return h;
        }

        if s.item.as_ref().is_some_and(|i| !i.is_empty()) {
            h = h.child(
                self.story_button(
                    p,
                    "story-rename",
                    "重命名工程",
                    |s, w, c| s.review_story(Request::Rename, w, c),
                    cx,
                )
                .child(glyph(I::Pen, 14.))
                .when(layout.width >= 700., |v| v.child("改名")),
            );
            h = if s.saving() {
                h.child(disabled(p, "保存中"))
            } else {
                h.child(
                    self.story_button(
                        p.primary(),
                        "story-save",
                        "保存工程",
                        |s, w, c| s.story_action(Action::Save, w, c),
                        cx,
                    )
                    .child(if s.save_failed {
                        "重试保存"
                    } else {
                        "保存"
                    }),
                )
            };
        }
        h
    }

    fn story_status(&self, p: Palette, cx: &Context<Self>) -> Div {
        let s = &self.storyboard;
        let mut status = stack().w_full().flex_shrink_0().gap(px(6.));
        let mut first = line().child(
            p.note(s.status())
                .flex_1()
                .min_w(px(122.))
                .text_color(rgb(if s.save_failed { p.bad } else { p.muted })),
        );
        if !s.busy() {
            if s.can_recover() {
                first = first.child(
                    self.story_button(
                        p,
                        "story-recover",
                        "续查原任务",
                        |s, w, c| {
                            if s.storyboard.can_recover() {
                                s.story_action(Action::Recover, w, c)
                            }
                        },
                        cx,
                    )
                    .bg(rgb(p.soft))
                    .text_color(rgb(p.accent))
                    .child("续查原任务"),
                );
            }
            if review::can_discard(s) {
                first = first.child(
                    self.story_button(
                        p,
                        "story-discard",
                        "放弃修改并重新读取",
                        |s, w, c| s.review_story(Request::Discard, w, c),
                        cx,
                    )
                    .text_color(rgb(p.bad))
                    .child("放弃修改并重读"),
                );
            }
            if s.item.is_none()
                || s.notice.is_some()
                || s.text_choices.is_empty()
                || s.video_choices.is_empty()
            {
                first = first.child(
                    self.story_button(
                        p,
                        "story-refresh",
                        "刷新",
                        |s, w, c| s.story_action(Action::Refresh, w, c),
                        cx,
                    )
                    .child(glyph(I::RefreshCw, 13.))
                    .child("刷新"),
                );
            }
        }
        status = status.child(first);
        let unsaved = s
            .projects
            .iter()
            .filter(|item| s.current_id() != Some(item.id.as_str()) && s.needs_save(&item.id))
            .count();
        if unsaved > 0 {
            status = status.child(
                p.note(format!(
                    "另有 {unsaved} 个工程保存失败，请从工程库打开并重试保存。"
                ))
                .w_full()
                .p(px(8.))
                .rounded(px(8.))
                .bg(rgb(p.error_bg))
                .text_color(rgb(p.bad)),
            );
        }
        for (msg, color, background) in [
            (&self.story_panel.message, p.bad, p.error_bg),
            (&s.notice, p.warn, p.soft),
            (&s.receipt, p.detail, p.rail),
        ] {
            if let Some(msg) = msg {
                status = status.child(
                    p.note(msg.clone())
                        .w_full()
                        .p(px(8.))
                        .rounded(px(8.))
                        .bg(rgb(background))
                        .text_color(rgb(color)),
                );
            }
        }
        status
    }

    pub(in crate::desk) fn story_page(
        &self,
        width: f32,
        height: f32,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let l = Layout::new(width, height);
        let p = Palette::new(self.light);
        let root = stack()
            .id("story-page")
            .min_h_0()
            .flex_1()
            .w_full()
            .overflow_hidden()
            .bg(rgb(p.bg))
            .text_color(rgb(p.text));
        if !self.story_current(&self.storyboard.stamp) {
            return root.child(p.note("正在切换分镜工作区…").p(px(16.)));
        }
        if let Some(sheet) = &self.story_panel.sheet {
            return match sheet {
                Sheet::Review(review) => root.child(self.story_review(review, l, p, cx)),
                Sheet::Pick(kind) => root.child(self.story_picker(*kind, l, p, cx)),
                Sheet::Import(token) => root.child(self.story_import(token, l, p, cx)),
            };
        }
        let root = root.child(self.story_header(l, p, cx));
        if !self.storyboard.supported() {
            return root.child(
                p.note(
                    self.storyboard
                        .notice
                        .clone()
                        .unwrap_or_else(|| "当前账号暂不支持视频剪辑。".into()),
                )
                .p(px(18.)),
            );
        }
        let body = stack()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .gap(px(12.))
            .py(px(12.))
            .child(self.story_status(p, cx));
        let scroll = stack()
            .id("story-main")
            .flex_1()
            .min_h_0()
            .min_w_0()
            .overflow_y_scroll()
            .track_scroll(&self.story_panel.body);
        let content = div()
            .flex()
            .w(px(l.width))
            .mx(px(l.margin))
            .gap(px(14.))
            .flex_1()
            .min_h_0();
        let Some(project) = self.storyboard.project() else {
            return root.child(content.child(scroll.child(body)));
        };
        let busy = self.storyboard.busy();
        let has = !project.shots.is_empty();
        let detail =
            !l.split && has && self.story_panel.detail && self.storyboard.selected.is_some();
        if l.split && has {
            let body = body
                .child(self.story_idea(project, l, p, cx))
                .child(self.story_editor(project, l, p, cx));
            return root.child(
                content
                    .child(self.story_rail(project, l, p, cx))
                    .child(scroll.child(body)),
            );
        }
        let body = if detail {
            body.child(self.story_editor(project, l, p, cx))
        } else {
            let body = body.child(self.story_idea(project, l, p, cx));
            if has {
                body.child(self.story_rail(project, l, p, cx))
            } else if !busy {
                body.child(self.story_examples(p, cx))
            } else {
                body
            }
        };
        root.child(content.child(scroll.child(body)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn both_panes_fit_after_navigation_and_cover_the_usable_width() {
        for width in [300., 390., 540., 696., 831., 832., 900., 1120., 1480.] {
            let l = Layout::new(width, 480.);
            assert!(l.short);
            assert!((l.width + 2. * l.margin - width).abs() < 0.1);
            if l.split {
                assert!(l.width - l.rail - 14. >= 500.);
            } else {
                assert_eq!(l.width, l.rail);
            }
        }
    }
}
