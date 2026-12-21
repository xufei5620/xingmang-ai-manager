use super::*;
use page::{Layout, card, choice, disabled, line};
use review::Request;
use story::{Settings, Shot};
use xingmang_account_core::video::Aspect;

const EXAMPLES: [(&str, &str); 3] = [
    (
        "雨夜的小猫",
        "雨夜，一只橘猫沿着街边的灯光找回家的路。它在熟悉的门口抬起头，主人推门，把它抱进温暖的屋里。",
    ),
    (
        "清晨咖啡馆",
        "清晨的咖啡馆。微距拍磨豆、注水和杯口的热气，镜头慢慢拉远，看见窗边的客人接过咖啡。",
    ),
    (
        "桌面改造",
        "镜头俯拍杂乱的书桌，书本、纸张和耳机依次归位。最后点亮暖色台灯，拍出整洁安静的工作角。",
    ),
];

fn area(
    p: Palette,
    field: &Entity<TextareaState>,
    label: &'static str,
    max: usize,
    l: Layout,
    cx: &App,
) -> Div {
    let n = field.read(cx).value().encode_utf16().count();
    let input = Styled::max_h(
        Textarea::new(field).aria_label(label),
        px(if l.short { 96. } else { 136. }),
    )
    .w_full()
    .text_size(px(14.))
    .font_family(FONT)
    .bg(rgb(p.input))
    .text_color(rgb(p.text))
    .rounded(px(9.));
    stack()
        .w_full()
        .gap(px(6.))
        .flex_shrink_0()
        .child(
            line()
                .child(glyph(I::Pen, 14.).text_color(rgb(p.accent)))
                .child(div().font_weight(FontWeight::SEMIBOLD).child(label))
                .child(gap())
                .child(p.note(format!("{n} / {max}")).text_color(rgb(if n > max {
                    p.bad
                } else {
                    p.muted
                }))),
        )
        .child(
            div()
                .w_full()
                .rounded(px(9.))
                .border_1()
                .border_color(rgb(p.border))
                .child(input),
        )
}

impl Desk {
    fn story_model(
        &self,
        kind: Picker,
        spec: &Settings,
        p: Palette,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let (id, caption, model, group) = if kind == Picker::Text {
            (
                "story-text-model",
                "文字模型",
                &spec.text_model,
                &spec.text_group,
            )
        } else {
            (
                "story-video-model",
                "视频模型",
                &spec.video_model,
                &spec.video_group,
            )
        };
        self.story_button(p, id, caption, move |s, w, c| s.pick_story(kind, w, c), cx)
            .h(px(35.))
            .w_full()
            .border_1()
            .border_color(rgb(p.line))
            .child(p.note(caption))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(if model.is_empty() {
                        "选择模型".to_owned()
                    } else {
                        model.clone()
                    }),
            )
            .when(!group.is_empty(), |b| {
                b.child(p.note(format!("分组 · {group}")).max_w(px(150.)).truncate())
            })
            .child(glyph(I::ChevronDown, 14.))
    }

    fn story_duration(
        &self,
        spec: &Settings,
        shot: Option<(usize, &Shot)>,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let label = match shot {
            Some((_, shot)) if shot.clip.is_some() => "重新生成时长",
            Some(_) => "本镜时长",
            None => "每段时长",
        };
        let value = shot.map_or(spec.seconds_per_shot, |(_, shot)| shot.seconds(spec));
        let index = shot.map(|(i, _)| i);
        let id = if shot.is_some() {
            "story-shot-seconds"
        } else {
            "story-seconds"
        };
        let mut row = line().child(p.note(label));
        let mut values = story::seconds_choices(&spec.video_model);
        if !values.contains(&value) {
            values.push(value);
            values.sort_unstable()
        }
        for n in values {
            let text = format!("{n} 秒");
            let b = self.story_button(
                p,
                (id, usize::from(n)),
                text.clone(),
                move |s, w, c| {
                    let cmd = match index {
                        Some(i) if s.storyboard.selected == Some(i) => Action::ShotSeconds(i, n),
                        Some(_) => return,
                        None => Action::Seconds(n),
                    };
                    s.story_action(cmd, w, c);
                },
                cx,
            );
            row = row.child(choice(p, b, value == n).child(text));
        }
        row
    }

    pub(super) fn story_idea(
        &self,
        project: &Project,
        l: Layout,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let s = &self.storyboard;
        let spec = &project.settings;
        let has = !project.shots.is_empty();
        if s.busy() || has && self.story_panel.collapsed {
            let summary = if spec.idea.trim().is_empty() {
                "手动分镜".to_owned()
            } else {
                spec.idea.split_whitespace().collect::<Vec<_>>().join(" ")
            };
            return card(p).child(
                line()
                    .child(glyph(I::Pen, 14.).text_color(rgb(p.accent)))
                    .child(div().flex_1().min_w_0().truncate().child(summary))
                    .when(!s.busy(), |v| {
                        v.child(
                            self.story_button(
                                p,
                                "story-expand",
                                "展开想法与设置",
                                |s, _, _| s.story_panel.collapsed = false,
                                cx,
                            )
                            .child("想法与设置")
                            .child(glyph(I::ChevronDown, 14.)),
                        )
                    }),
            );
        }
        let mut aspects = line().child(p.note("画面"));
        for (i, &a) in Aspect::variants().iter().enumerate() {
            let b = self.story_button(
                p,
                ("story-aspect", i),
                a.label(),
                move |s, w, c| s.story_action(Action::Aspect(a.ratio().into()), w, c),
                cx,
            );
            aspects = aspects.child(choice(p, b, spec.aspect == a.ratio()).child(a.label()));
        }
        let captions = spec.captions;
        let subtitles = self.story_button(
            p,
            "story-captions",
            "加字幕",
            move |s, w, c| s.story_action(Action::Captions(!captions), w, c),
            cx,
        );
        aspects = aspects.child(
            choice(p, subtitles, captions)
                .when(captions, |b| b.child(glyph(I::Check, 13.)))
                .child("加字幕"),
        );
        let mut counts = line().child(p.note("镜头数"));
        for n in story::SHOT_COUNTS {
            let b = self.story_button(
                p,
                ("story-count", usize::from(n)),
                format!("{n} 个镜头"),
                move |s, w, c| s.story_action(Action::ShotCount(n), w, c),
                cx,
            );
            counts = counts.child(
                choice(p, b, spec.shot_count == n)
                    .min_w(px(28.))
                    .child(n.to_string()),
            );
        }
        let label = if has {
            "重新编写分镜"
        } else {
            "编写分镜"
        };
        let mut actions = line();
        if has {
            actions = actions.child(
                self.story_button(
                    p,
                    "story-collapse",
                    "收起想法",
                    |s, w, c| {
                        s.story_panel.collapsed = true;
                        s.story_panel.body.set_offset(Point::default());
                        w.focus(&s.focus, c);
                    },
                    cx,
                )
                .child("收起想法"),
            )
        } else {
            actions = actions.child(
                self.story_button(p, "story-add", "手动添加镜头", Self::add_story_shot, cx)
                    .child(glyph(I::Plus, 14.))
                    .child("手动添加镜头"),
            );
        }
        actions = actions.child(gap());
        actions =
            if s.can_plan() && !s.prices_busy() && !s.models_busy() && !spec.idea.trim().is_empty()
            {
                actions.child(
                    self.story_button(
                        p.primary(),
                        "story-plan",
                        label,
                        |s, w, c| s.review_story(Request::Plan, w, c),
                        cx,
                    )
                    .child(glyph(I::WandSparkles, 15.))
                    .child(label),
                )
            } else {
                actions.child(disabled(p, label))
            };
        let mut body = card(p)
            .child(area(
                p,
                &self.story_panel.idea,
                "想拍什么",
                story::MAX_IDEA_LENGTH,
                l,
                cx,
            ))
            .child(aspects)
            .child(counts)
            .child(self.story_duration(spec, None, p, cx));
        if s.models_busy() {
            body = body.child(p.note("正在读取文字和视频模型…"));
        } else {
            body = body
                .child(self.story_model(Picker::Text, spec, p, cx))
                .child(self.story_model(Picker::Video, spec, p, cx));
        }
        body.child(actions).child(p.note(if s.offline() {
            "练习使用示例分镜和片段，不消耗账号额度。"
        } else {
            "编写分镜按文字模型用量计费，视频按片段另行计费。"
        }))
    }

    pub(super) fn story_examples(&self, p: Palette, cx: &Context<Self>) -> Div {
        let mut body = card(p).child(
            line()
                .child(glyph(I::Sparkles, 15.).text_color(rgb(p.accent)))
                .child(div().font_weight(FontWeight::SEMIBOLD).child("示例想法"))
                .child(p.note("选一个试试，填入后可以修改")),
        );
        for (i, (name, text)) in EXAMPLES.into_iter().enumerate() {
            body = body.child(
                self.story_button(
                    p,
                    ("story-example", i),
                    name,
                    move |s, w, c| {
                        if !s.story_ready() {
                            return;
                        }
                        s.story_panel.body.set_offset(Point::default());
                        s.story_panel.idea.update(c, |field, c| {
                            field.replace_all(text, w, c);
                            field.focus(w, c);
                        });
                    },
                    cx,
                )
                .w_full()
                .h(px(39.))
                .gap(px(12.))
                .bg(rgb(p.rail))
                .child(
                    div()
                        .w(px(68.))
                        .flex_shrink_0()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(name),
                )
                .child(p.note(text).flex_1().min_w_0().truncate())
                .child(glyph(I::ChevronRight, 14.)),
            );
        }
        body
    }

    fn story_trim(
        &self,
        index: usize,
        shot: &Shot,
        spec: &Settings,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let (total, keep) = shots::duration(shot, spec);
        let mut box_el = stack()
            .w_full()
            .flex_shrink_0()
            .gap(px(7.))
            .pt(px(4.))
            .child(
                line()
                    .child(div().font_weight(FontWeight::SEMIBOLD).child("裁切片段"))
                    .child(gap())
                    .child(p.note(format!("保留 {keep:.1} / {total:.1} 秒"))),
            );
        if total > 0. {
            let stripe = |secs: f64, tint| {
                div()
                    .h_full()
                    .w(relative((secs / total).clamp(0., 1.) as f32))
                    .bg(rgb(tint))
            };
            box_el = box_el.child(
                row()
                    .w_full()
                    .h(px(9.))
                    .overflow_hidden()
                    .rounded(px(4.))
                    .child(stripe(shot.trim_start, p.hover))
                    .child(stripe(keep, p.accent))
                    .child(stripe(shot.trim_end, p.hover)),
            );
        }
        for (side, id, label, current) in [
            (
                TrimSide::Start,
                "story-trim-start",
                "剪掉开头",
                shot.trim_start,
            ),
            (TrimSide::End, "story-trim-end", "剪掉结尾", shot.trim_end),
        ] {
            let mut opts = line().child(p.note(label));
            for (k, n) in shot.trim_options(side, spec).into_iter().enumerate() {
                let text = if n == 0. {
                    "不剪".into()
                } else {
                    format!("{n} 秒")
                };
                let b = self.story_button(
                    p,
                    (id, k),
                    format!("{label} {text}"),
                    move |s, w, c| {
                        if n != current && s.storyboard.selected == Some(index) {
                            s.story_action(Action::Trim(index, side, n), w, c)
                        }
                    },
                    cx,
                );
                opts = opts.child(choice(p, b, current == n).child(text))
            }
            box_el = box_el.child(opts);
        }
        box_el
    }

    fn story_media(
        &self,
        index: usize,
        shot: &Shot,
        spec: &Settings,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let mut media = stack().w_full().gap(px(8.)).flex_shrink_0();
        let s = &self.storyboard;
        let mut buttons = line();
        if !shot.borrowed {
            let label = if shot.image.is_some() {
                "更换开头图"
            } else if s.offline() {
                "添加示例图"
            } else {
                "用一张图开头"
            };
            buttons = buttons.child(
                self.story_button(
                    p,
                    "story-attach",
                    label,
                    move |s, w, c| s.story_action(Action::Attach(index), w, c),
                    cx,
                )
                .bg(rgb(p.rail))
                .child(glyph(I::ImagePlus, 14.))
                .child(label),
            );
            if shot.image.is_some() {
                buttons = buttons.child(
                    self.story_button(
                        p,
                        "story-remove-image",
                        "移除开头图",
                        move |s, w, c| s.story_action(Action::RemoveImage(index), w, c),
                        cx,
                    )
                    .child(glyph(I::X, 12.))
                    .child("移除开头图"),
                );
            }
        }
        let label = if shot.clip.is_some() {
            "更换片段"
        } else {
            "使用已有片段"
        };
        buttons = buttons.child(
            self.story_button(
                p,
                "story-clips",
                label,
                move |s, w, c| s.pick_story(Picker::Clips(index), w, c),
                cx,
            )
            .bg(rgb(p.rail))
            .child(glyph(I::Clapperboard, 14.))
            .child(label),
        );
        if shot.borrowed && shot.clip.is_some() {
            buttons = buttons.child(
                self.story_button(
                    p,
                    "story-remove-clip",
                    "不使用此片段",
                    move |s, w, c| s.story_action(Action::RemoveClip(index), w, c),
                    cx,
                )
                .child(glyph(I::X, 12.))
                .child("不使用此片段"),
            );
        }
        if shot.clip.is_some() {
            media = media.child(self.story_trim(index, shot, spec, p, cx));
        }
        media = media.child(buttons);
        if shot.borrowed {
            return media.child(p.note("正在使用作品库的片段。移除后可以按画面描述重新生成。"));
        }
        if shot.clip.is_some() {
            media = media.child(p.note("修改描述、开头图或时长后，重新生成才会替换原片段。"));
        }
        let g = Generation::One(index);
        let label = if shot.clip.is_some() {
            "重新生成这一镜"
        } else {
            "生成这一镜"
        };
        media.child(self.story_generate("story-generate-one", label.to_owned(), g, p, cx))
    }

    pub(super) fn story_editor(
        &self,
        project: &Project,
        l: Layout,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let Some(i) = self
            .storyboard
            .selected
            .filter(|i| *i < project.shots.len())
        else {
            return card(p).child(p.note("选择一个镜头开始编辑。"));
        };
        let shot = &project.shots[i];
        let n = project.shots.len();
        let mut body = card(p);
        if !l.split {
            let mut nav = line()
                .child(
                    self.story_button(p, "story-list", "返回镜头列表", Self::show_story_list, cx)
                        .child(glyph(I::ArrowLeft, 14.))
                        .child("镜头列表"),
                )
                .child(gap());
            if i > 0 {
                nav = nav.child(
                    self.story_button(
                        p,
                        "story-prev",
                        "上一镜",
                        move |s, w, c| s.select_story_shot(i - 1, true, w, c),
                        cx,
                    )
                    .child("上一镜"),
                )
            }
            if i + 1 < n {
                nav = nav.child(
                    self.story_button(
                        p,
                        "story-next",
                        "下一镜",
                        move |s, w, c| s.select_story_shot(i + 1, true, w, c),
                        cx,
                    )
                    .child("下一镜"),
                )
            }
            body = body.child(nav);
        }
        let mut title = line()
            .child(
                div()
                    .text_size(px(15.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(format!("第 {} / {n} 镜", i + 1)),
            )
            .child(shots::state(shot, p))
            .child(gap());
        if self.storyboard.busy() || shot.is_busy() {
            return body
                .child(title)
                .child(p.note(shot.prompt.clone()).w_full().truncate());
        }
        if i > 0 {
            title = title.child(
                self.story_button(
                    p,
                    "story-up",
                    "上移镜头",
                    move |s, w, c| s.move_story_shot(i, i - 1, w, c),
                    cx,
                )
                .child("上移"),
            );
        }
        if i + 1 < n {
            title = title.child(
                self.story_button(
                    p,
                    "story-down",
                    "下移镜头",
                    move |s, w, c| s.move_story_shot(i, i + 1, w, c),
                    cx,
                )
                .child("下移"),
            );
        }
        title = title.child(
            self.story_button(
                p,
                "story-remove",
                "删除此镜头",
                move |s, w, c| s.review_story(Request::Remove(i), w, c),
                cx,
            )
            .text_color(rgb(p.bad))
            .child(glyph(I::Trash, 14.))
            .child("删除"),
        );
        body = body.child(title);
        if let Some(error) = &shot.error {
            body = body.child(p.note(error.clone()).text_color(rgb(p.bad)));
        }
        if shot.unconfirmed || shot.unrecorded {
            body = body.child(
                p.note("上次任务结果不明，请先核对用量，避免重复扣费。")
                    .text_color(rgb(p.warn)),
            );
        }
        if !shot.borrowed {
            body = body.child(area(
                p,
                &self.story_panel.prompt,
                "画面描述",
                story::MAX_PROMPT_LENGTH,
                l,
                cx,
            ));
        }
        if project.settings.captions {
            let count = self
                .story_panel
                .caption
                .read(cx)
                .value()
                .encode_utf16()
                .count();
            body = body
                .child(
                    line()
                        .child(p.note("字幕"))
                        .child(gap())
                        .child(p.note(format!("{count} / {}", story::MAX_CAPTION_LENGTH))),
                )
                .child(p.input(&self.story_panel.caption, "镜头字幕"));
        }
        if !shot.borrowed {
            body = body.child(self.story_duration(&project.settings, Some((i, shot)), p, cx));
        }
        body.child(self.story_media(i, shot, &project.settings, p, cx))
    }
}
