use super::*;
use page::{Layout, card, disabled, line};
use story::{Shot, ShotStatus};

// The model duration is a request for the next generation. A clip already
// attached to the shot has its own time base, even when it wasn't borrowed.
pub(super) fn duration(shot: &Shot, spec: &story::Settings) -> (f64, f64) {
    let Some(clip) = &shot.clip else {
        let planned = f64::from(shot.seconds(spec));
        return (planned, planned);
    };
    let source = clip.duration_seconds.unwrap_or_else(|| shot.length(spec));
    (source, (source - shot.trim_start - shot.trim_end).max(0.))
}

#[derive(Clone, Copy)]
struct ShotDrag {
    binding: EntityId,
    epoch: u64,
    version: u64,
    from: usize,
    p: Palette,
    anchor: Point<Pixels>,
}

impl Render for ShotDrag {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let p = self.p;
        div()
            .pl(self.anchor.x - px(35.))
            .pt(self.anchor.y - px(16.))
            .child(
                row()
                    .h(px(32.))
                    .px(px(12.))
                    .rounded(px(9.))
                    .bg(rgb(p.primary))
                    .text_color(rgb(p.ink))
                    .text_size(px(13.))
                    .child(format!("第 {} 镜", self.from + 1)),
            )
    }
}

pub(super) fn state(shot: &Shot, p: Palette) -> Div {
    let (label, tint): (String, u32) = match shot.status {
        ShotStatus::Queued => ("排队中".into(), p.detail),
        ShotStatus::Generating if shot.delayed => ("排队较久".into(), p.warn),
        ShotStatus::Generating => (
            shot.progress
                .map(|n| format!("生成 {}%", n.min(100)))
                .unwrap_or_else(|| "生成中".into()),
            p.accent,
        ),
        _ if shot.unconfirmed || shot.unrecorded => ("结果不明".into(), p.warn),
        _ if shot.request_id.is_some() => ("待续查".into(), p.warn),
        ShotStatus::Failed => ("未完成".into(), p.bad),
        _ if shot.borrowed => ("已有片段".into(), p.accent),
        _ if shot.clip.is_some() => ("已生成".into(), p.accent),
        _ => ("待生成".into(), p.muted),
    };
    badge(label, tint)
}

impl Desk {
    pub(super) fn add_story_shot(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.story_ready() {
            return;
        }
        let Some(n) = self
            .storyboard
            .project()
            .map(|p| p.shots.len())
            .filter(|n| *n < story::MAX_SHOTS)
        else {
            return;
        };
        self.story_action(Action::Add, w, cx);
        if self.storyboard.project().is_some_and(|p| p.shots.len() > n) {
            self.story_panel.collapsed = true;
            self.story_panel.detail = true;
            self.story_panel.body.set_offset(Point::default());
            self.story_panel.rail.scroll_to_bottom();
            w.focus(&self.story_panel.prompt.read(cx).focus_handle(cx), cx);
        }
    }

    pub(super) fn select_story_shot(
        &mut self,
        index: usize,
        detail: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.story_ready()
            || self
                .storyboard
                .project()
                .is_none_or(|p| index >= p.shots.len())
        {
            return;
        }
        if self.storyboard.selected != Some(index) {
            self.story_action(Action::Select(index), w, cx);
        }
        if self.storyboard.selected == Some(index) {
            self.story_panel.detail = detail;
            self.story_panel.collapsed = true;
            self.story_panel.body.set_offset(Point::default());
            self.story_panel.rail.scroll_to_item(index);
            w.focus(&self.focus, cx);
            cx.notify();
        }
    }

    pub(super) fn move_story_shot(
        &mut self,
        from: usize,
        to: usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.story_ready()
            || from == to
            || self
                .storyboard
                .project()
                .is_none_or(|p| from.max(to) >= p.shots.len())
        {
            return;
        }
        self.story_action(Action::Move(from, to), w, cx);
        self.story_panel.rail.scroll_to_item(to);
        cx.notify();
    }

    pub(super) fn story_generate(
        &self,
        id: &'static str,
        label: String,
        g: Generation,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let s = &self.storyboard;
        let mut holder = stack().w_full().gap(px(5.)).flex_shrink_0();
        let quote = s.generation_quote(g);
        if s.busy() || s.prices_busy() || s.models_busy() || quote.is_err() {
            holder = holder.child(disabled(p, label).w_full().justify_center());
            if !s.busy()
                && let Err(message) = quote
            {
                holder = holder.child(p.note(message).text_color(rgb(p.warn)));
            }
            holder
        } else {
            holder.child(
                self.story_button(
                    p.primary(),
                    id,
                    label.clone(),
                    move |s, w, c| s.review_story(review::Request::Generate(g), w, c),
                    cx,
                )
                .w_full()
                .child(glyph(I::Sparkles, 14.))
                .child(label),
            )
        }
    }

    fn story_shot(
        &self,
        i: usize,
        project: &Project,
        l: Layout,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let shot = &project.shots[i];
        let selected = self.storyboard.selected == Some(i);
        let seconds = (duration(shot, &project.settings).1 * 10.).round() / 10.;
        let preview = if shot.prompt.trim().is_empty() {
            if shot.borrowed {
                "来自作品库"
            } else {
                "未填写画面描述"
            }
            .to_owned()
        } else {
            shot.prompt.split_whitespace().collect::<Vec<_>>().join(" ")
        };
        let meta = format!(
            "{seconds} 秒{}",
            if shot.image.is_some() {
                " · 有开头图"
            } else {
                ""
            }
        );
        let tile = row()
            .w(px(40.))
            .h(px(42.))
            .rounded(px(7.))
            .bg(rgb(if selected { p.user_line } else { p.rail }))
            .flex_shrink_0()
            .justify_center()
            .text_color(rgb(if selected { p.accent } else { p.detail }))
            .font_weight(FontWeight::SEMIBOLD)
            .child(format!("{:02}", i + 1));
        let info = stack()
            .flex_1()
            .min_w_0()
            .gap(px(4.))
            .child(
                row()
                    .w_full()
                    .gap(px(4.))
                    .child(p.note(meta).flex_1().min_w_0().truncate())
                    .child(state(shot, p)),
            )
            .child(div().w_full().truncate().child(preview));
        let frame = div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .rounded(px(10.))
            .overflow_hidden()
            .border_1()
            .border_color(rgb(if selected { p.user_line } else { p.line }))
            .bg(rgb(if selected { p.soft } else { p.bg }));
        if self.storyboard.busy() {
            return frame.child(
                row()
                    .w_full()
                    .h(px(68.))
                    .gap(px(8.))
                    .px(px(8.))
                    .child(tile)
                    .child(info),
            );
        }
        let drag = ShotDrag {
            binding: self.story_panel.idea.entity_id(),
            epoch: self.story_panel.epoch,
            version: self.storyboard.item.as_ref().map_or(0, |it| it.updated_at),
            from: i,
            p,
            anchor: Point::default(),
        };
        let target = self
            .story_button(
                p,
                ("story-shot", i),
                format!("第 {} 镜，拖动可排序", i + 1),
                move |s, w, c| s.select_story_shot(i, !l.split, w, c),
                cx,
            )
            .debug_selector(move || format!("story-row-{i}"))
            .aria_selected(selected)
            .w_full()
            .min_w_0()
            .h(px(68.))
            .px(px(8.))
            .gap(px(8.))
            .justify_start()
            .child(tile)
            .child(info)
            .when(!l.split, |b| b.child(glyph(I::ChevronRight, 14.)))
            .on_drag(drag, |source, anchor, _, cx| {
                cx.new(|_| ShotDrag { anchor, ..*source })
            })
            .drag_over::<ShotDrag>(move |style, from, _, _| {
                if from.binding == drag.binding && from.epoch == drag.epoch && from.from != i {
                    style
                        .bg(rgb(p.hover))
                        .border_1()
                        .border_color(rgb(p.accent))
                } else {
                    style
                }
            })
            .on_drop(cx.listener(move |s, from: &ShotDrag, w, c| {
                if from.binding == s.story_panel.idea.entity_id()
                    && from.epoch == s.story_panel.epoch
                    && drag.binding == from.binding
                    && drag.epoch == from.epoch
                    && s.storyboard
                        .item
                        .as_ref()
                        .is_some_and(|it| it.updated_at == from.version)
                    && s.story_ready()
                    && !s.story_panel.composing(c)
                {
                    s.story_panel.bump();
                    s.move_story_shot(from.from, i, w, c);
                }
            }));
        frame.child(target)
    }

    pub(super) fn story_rail(
        &self,
        project: &Project,
        l: Layout,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let total = project.shots.len();
        let done = project.shots.iter().filter(|s| s.clip.is_some()).count();
        let seconds = project
            .shots
            .iter()
            .map(|shot| duration(shot, &project.settings).1)
            .sum::<f64>();
        let mut rail = card(p)
            .when(l.split, |b| b.w(px(l.rail)).min_h_0().my(px(12.)))
            .child(
                line()
                    .child(glyph(I::Clapperboard, 15.).text_color(rgb(p.accent)))
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("{total} 个镜头")),
                    )
                    .child(gap())
                    .child(p.note(format!("约 {} 秒", (seconds * 10.).round() / 10.))),
            )
            .child(
                line()
                    .child(p.note(format!("已完成 {done} 段")))
                    .child(gap())
                    .child(p.note("拖动镜头排序")),
            );
        if !self.storyboard.busy() && done < total {
            let (g, label) = if done == 0 {
                (Generation::All, format!("生成全部 {total} 段"))
            } else {
                (
                    Generation::Remaining,
                    format!("生成剩余 {} 段", total - done),
                )
            };
            rail = rail.child(self.story_generate("story-generate", label, g, p, cx));
        }
        let rows = (0..total).map(|i| self.story_shot(i, project, l, p, cx));
        rail = if l.split {
            rail.child(
                stack()
                    .id("story-rail")
                    .w_full()
                    .flex_1()
                    .min_h_0()
                    .gap(px(7.))
                    .overflow_y_scroll()
                    .track_scroll(&self.story_panel.rail)
                    .children(rows),
            )
        } else {
            rail.child(stack().w_full().flex_shrink_0().gap(px(7.)).children(rows))
        };
        if total >= story::MAX_SHOTS {
            rail.child(
                p.note(format!("已达 {} 镜上限", story::MAX_SHOTS))
                    .text_center(),
            )
        } else if !self.storyboard.busy() {
            rail.child(
                self.story_button(p, "story-add", "加一个镜头", Self::add_story_shot, cx)
                    .w_full()
                    .border_1()
                    .border_color(rgb(p.line))
                    .child(glyph(I::Plus, 14.))
                    .child("加一个镜头"),
            )
        } else {
            rail
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_clip_uses_source_duration_even_after_changing_the_next_request() {
        let spec = story::Settings::default();
        let mut shot = Shot::new("one");
        shot.seconds = Some(6);
        let planned = f64::from(shot.seconds(&spec));
        assert_eq!(duration(&shot, &spec), (planned, planned));
        let mut clip = story::Clip::new("practice");
        clip.duration_seconds = Some(3.);
        shot.clip = Some(clip);
        shot.trim_start = 0.5;
        assert_eq!(duration(&shot, &spec), (3., 2.5));
        shot.seconds = Some(10);
        assert_eq!(duration(&shot, &spec), (3., 2.5));
        shot.borrowed = true;
        assert_eq!(duration(&shot, &spec), (3., 2.5));
    }
}
