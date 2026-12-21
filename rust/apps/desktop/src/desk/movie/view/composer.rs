use super::*;
use xingmang_account_core::video::CHAT_PROMPT_LIMIT;

#[derive(Clone, Copy)]
pub(super) struct Layout {
    pub(super) width: f32,
    pub(super) editor: f32,
    pub(super) results: f32,
    margin: f32,
    pub(super) split: bool,
    short: bool,
}

impl Layout {
    pub(super) fn new(width: f32, height: f32) -> Self {
        let pad = if width < 600. { 12. } else { 20. };
        let content = (width - pad * 2.).clamp(1., 1080.);
        let split = content >= 780.;
        let editor = if split {
            (content * 0.435).clamp(354., 438.)
        } else {
            content
        };
        Self {
            width: content,
            editor,
            results: if split {
                content - editor - 16.
            } else {
                content
            },
            margin: ((width - content) / 2.).max(0.),
            split,
            short: height < 690.,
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

pub(super) fn prompt_len(text: &str) -> usize {
    text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
        .encode_utf16()
        .count()
}

pub(super) fn invalid_prompt_control(text: &str) -> bool {
    text.bytes()
        .any(|b| b.is_ascii_control() && !matches!(b, b'\t' | b'\r' | b'\n'))
}

fn choice(button: Stateful<Div>, selected: bool, p: Palette) -> Stateful<Div> {
    button
        .aria_selected(selected)
        .rounded(px(7.))
        .border_1()
        .border_color(rgb(if selected { p.user_line } else { p.line }))
        .bg(rgb(if selected { p.soft } else { p.panel }))
        .text_color(rgb(if selected { p.accent } else { p.detail }))
        .when(selected, |b| {
            b.font_weight(FontWeight::SEMIBOLD)
                .child(glyph(I::Check, 13.))
        })
}

impl Desk {
    pub(super) fn save_movie_draft(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let editor = self.movie_panel.prompt.read(cx);
        if editor.is_composing() {
            return;
        }
        let value = editor.value();
        // Keep an oversized paste editable, but do not duplicate arbitrarily
        // large text in the adapter or fall back to the previous valid draft.
        if value.len() <= CHAT_PROMPT_LIMIT * 4 && self.movie.request.prompt != value.as_str() {
            self.movie_action(Action::Draft(value.to_string()), w, cx);
        }
    }

    pub(super) fn allow_movie_submit(&self, cx: &App) -> bool {
        let prompt = self.movie_panel.prompt.read(cx);
        let value = prompt.value();
        !prompt.is_composing()
            && !self.movie.busy()
            && !self.movie.models_busy()
            && self.movie.request.prompt == value.as_str()
            && (1..=CHAT_PROMPT_LIMIT).contains(&prompt_len(value.as_str()))
            && !invalid_prompt_control(value.as_str())
            && self.movie.can_generate()
    }

    fn movie_submit(&self, p: Palette, cx: &Context<Self>) -> Div {
        let holder = row().flex_shrink_0();
        if self.movie.can_stop() {
            let label = if self.movie.offline() {
                "停止练习"
            } else {
                "停止等待"
            };
            return holder.child(
                self.movie_button(
                    p.danger(),
                    "movie-stop",
                    label,
                    |s, w, c| {
                        if s.movie.can_stop() {
                            s.movie_action(Action::Stop, w, c);
                            s.focus_movie_prompt(w, c);
                        }
                    },
                    cx,
                )
                .child(glyph(I::Square, 13.))
                .child(label),
            );
        }
        let label = if self.movie.busy() {
            "处理中"
        } else if self.movie.offline() {
            "练习生成"
        } else {
            "生成视频"
        };
        if self.allow_movie_submit(cx) {
            holder.child(
                self.movie_button(p.primary(), "movie-submit", label, Self::review_movie, cx)
                    .child(glyph(I::Clapperboard, 15.))
                    .child(label),
            )
        } else {
            holder.child(
                row()
                    .h(px(30.))
                    .rounded(px(8.))
                    .px(px(13.))
                    .gap(px(5.))
                    .text_size(px(12.5))
                    .bg(rgb(p.hover))
                    .text_color(rgb(p.muted))
                    .child(glyph(I::Clapperboard, 15.))
                    .child(label),
            )
        }
    }

    fn movie_prompt(&self, short: bool, p: Palette, cx: &Context<Self>) -> Div {
        let field = &self.movie_panel.prompt;
        let value = field.read(cx).value();
        let count = prompt_len(value.as_str());
        let too_long = count > CHAT_PROMPT_LIMIT || value.len() > CHAT_PROMPT_LIMIT * 4;
        let invalid = invalid_prompt_control(value.as_str());
        let title = row()
            .w_full()
            .gap(px(6.))
            .child(glyph(I::Pen, 15.).text_color(rgb(p.accent)))
            .child(div().font_weight(FontWeight::SEMIBOLD).child("视频描述"))
            .child(gap())
            .child(
                p.note(format!("{count} / {CHAT_PROMPT_LIMIT}"))
                    .text_color(rgb(if too_long { p.bad } else { p.muted })),
            );
        let input = Styled::max_h(
            Textarea::new(field).aria_label("视频描述"),
            px(if short { 104. } else { 152. }),
        )
        .w_full()
        .text_size(px(14.))
        .font_family(FONT)
        .bg(rgb(p.input))
        .text_color(rgb(p.text))
        .rounded(px(9.));
        stack()
            .w_full()
            .gap(px(7.))
            .child(title)
            .child(
                div()
                    .rounded(px(9.))
                    .border_1()
                    .border_color(rgb(if too_long || invalid { p.bad } else { p.border }))
                    .on_action(cx.listener(|s, key: &gpui_component::input::Enter, w, c| {
                        // A rejected Enter must not insert a second, hidden edit.
                        let field = s.movie_panel.prompt.read(c);
                        if !key.shift
                            && !key.secondary
                            && !field.is_composing()
                            && field.focus_handle(c).is_focused(w)
                        {
                            c.stop_propagation();
                        } else {
                            c.propagate();
                        }
                    }))
                    .child(input),
            )
            .child(if too_long {
                p.note("视频描述过长，请删减后再试。")
                    .text_color(rgb(p.bad))
            } else if invalid {
                p.note("描述中有无法识别的字符，请修改后再生成。")
                    .text_color(rgb(p.bad))
            } else {
                p.note("Enter 核对设置，Shift + Enter 换行")
            })
    }

    fn movie_settings(&self, p: Palette, cx: &Context<Self>) -> Div {
        let req = &self.movie.request;
        let title = if req.model.is_empty() {
            "选择视频模型"
        } else {
            req.model.as_str()
        };
        let model = self
            .movie_button(
                p,
                "movie-model",
                "选择视频模型和分组",
                Self::show_movie_models,
                cx,
            )
            .w_full()
            .h(px(36.))
            .border_1()
            .border_color(rgb(p.line))
            .child(glyph(I::Box, 15.))
            .child(div().flex_1().min_w_0().truncate().child(title.to_owned()))
            .when(!req.group.is_empty(), |b| {
                b.child(p.note(req.group.clone()).max_w(px(110.)).truncate())
            })
            .child(glyph(I::ChevronDown, 15.));
        let settings = stack().w_full().min_w_0().gap(px(8.)).child(model);
        let durations = chat_seconds_choices(&req.model);
        if durations.is_empty() || self.movie.models_busy() {
            return settings.child(p.note(if self.movie.models_busy() {
                "正在读取视频模型…"
            } else {
                "请先选择可用的视频模型。"
            }));
        }
        let mut aspects = row().w_full().flex_wrap().gap(px(6.)).child(p.note("画面"));
        for (i, &aspect) in Aspect::variants().iter().enumerate() {
            let b = self.movie_button(
                p,
                ("movie-aspect", i),
                aspect.label(),
                move |s, w, c| s.movie_action(Action::SetAspect(aspect), w, c),
                cx,
            );
            aspects =
                aspects.child(choice(b, self.movie.aspect == aspect, p).child(aspect.label()));
        }
        let mut seconds = row().w_full().flex_wrap().gap(px(5.)).child(p.note("时长"));
        for &n in durations {
            let label = format!("{n} 秒");
            let b = self.movie_button(
                p,
                ("movie-seconds", usize::from(n)),
                label.clone(),
                move |s, w, c| s.movie_action(Action::SetSeconds(n), w, c),
                cx,
            );
            seconds = seconds.child(
                choice(b, req.params.seconds == n, p)
                    .px(px(6.))
                    .child(label),
            );
        }
        settings.child(aspects).child(seconds)
    }

    pub(super) fn movie_frame(&self, height: f32, p: Palette) -> Div {
        let view = row()
            .w_full()
            .min_w_0()
            .h(px(height))
            .justify_center()
            .rounded(px(9.))
            .bg(rgb(p.rail))
            .overflow_hidden();
        if let Some((_, texture)) = &self.movie_panel.preview {
            view.child(
                img(texture.clone())
                    .size_full()
                    .object_fit(ObjectFit::Contain),
            )
        } else {
            view.child(p.note("开头图暂时不可用"))
        }
    }

    fn movie_source(&self, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.movie;
        let mut body = stack().w_full().gap(px(7.));
        if let Some(source) = session.sources.first() {
            let (width, height) = source.picture.size();
            let preview = self
                .movie_button(
                    p,
                    "movie-frame",
                    "查看开头图",
                    |s, w, c| {
                        if s.movie_ready() && !s.movie.sources.is_empty() {
                            s.movie_panel.set_sheet(Some(Sheet::Frame));
                            w.focus(&s.focus, c);
                            c.notify();
                        }
                    },
                    cx,
                )
                .p(px(0.))
                .w(px(80.))
                .h(px(58.))
                .child(self.movie_frame(56., p));
            body = body.child(
                row()
                    .w_full()
                    .gap(px(8.))
                    .child(preview)
                    .child(
                        stack()
                            .flex_1()
                            .min_w_0()
                            .child(p.note("开头图  1 / 1"))
                            .child(p.note(format!("{width} × {height}")).truncate()),
                    )
                    .child(
                        self.movie_button(
                            p,
                            "movie-remove",
                            "移除开头图",
                            |s, w, c| s.movie_action(Action::RemoveSource(0), w, c),
                            cx,
                        )
                        .child(glyph(I::X, 14.))
                        .child("移除"),
                    ),
            );
            if !session.supports_start_image() {
                body = body.child(
                    p.note("当前模型不支持开头图，请更换模型或移除图片。")
                        .text_color(rgb(p.bad)),
                );
            }
        } else if session.supports_start_image() {
            let label = if session.offline() {
                "添加示例图"
            } else {
                "添加开头图"
            };
            let mut actions = row()
                .w_full()
                .gap(px(6.))
                .flex_wrap()
                .child(p.note("开头图  0 / 1"))
                .child(
                    self.movie_button(
                        p,
                        "movie-attach",
                        label,
                        |s, w, c| s.movie_action(Action::Attach, w, c),
                        cx,
                    )
                    .bg(rgb(p.rail))
                    .child(glyph(I::ImagePlus, 14.))
                    .child(label),
                );
            if !session.offline() {
                actions = actions.child(
                    self.movie_button(
                        p,
                        "movie-paste",
                        "从剪贴板粘贴开头图",
                        |s, w, c| s.movie_action(Action::Paste, w, c),
                        cx,
                    )
                    .child("粘贴图片"),
                );
                body = body
                    .child(actions)
                    .child(p.note("支持 1 张 PNG、JPEG 或静态 WebP 图片。"));
            } else {
                body = body.child(actions);
            }
        }
        body
    }

    fn movie_editor(&self, layout: Layout, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.movie;
        let editor = card(p).w(px(layout.editor));
        if let Some(previous) = self.recovering_movie_request() {
            return editor
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child("正在查询原任务"),
                )
                .child(p.note(previous.model.clone()).truncate())
                .child(p.note(previous.group.clone()).truncate())
                .child(p.note("本次不会重新提交描述或开头图。"));
        }
        if session.busy() {
            return editor
                .child(div().font_weight(FontWeight::SEMIBOLD).child("当前设置"))
                .child(p.note(session.request.model.clone()).truncate())
                .child(p.note(format!(
                    "{} · {} 秒",
                    session.aspect.label(),
                    session.request.params.seconds
                )));
        }
        editor
            .child(self.movie_prompt(layout.short, p, cx))
            .child(self.movie_settings(p, cx))
            .child(div().w_full().h(px(1.)).bg(rgb(p.line)))
            .child(self.movie_source(p, cx))
            .when(
                !session.offline() && !session.request.model.is_empty(),
                |v| {
                    v.child(p.note(if session.prices_busy() {
                        "正在核对费用…".into()
                    } else {
                        session.quote()
                    }))
                },
            )
    }

    pub(in crate::desk) fn movie_page(
        &self,
        width: f32,
        height: f32,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let layout = Layout::new(width, height);
        let p = Palette::new(self.light);
        let root = stack()
            .id("movie-page")
            .min_h_0()
            .flex_1()
            .w_full()
            .overflow_hidden()
            .bg(rgb(p.bg))
            .text_color(rgb(p.text));
        if !self.movie_current(&self.movie.stamp) {
            return root.child(p.note("正在切换视频工作区…").p(px(16.)));
        }
        if let Some(sheet) = &self.movie_panel.sheet {
            return root.child(self.movie_sheet(sheet, layout.width, height, p, cx));
        }
        let supported = self.movie_supported();
        let header = row()
            .w_full()
            .flex_shrink_0()
            .gap(px(8.))
            .px(px(layout.margin))
            .py(px(10.))
            .border_b_1()
            .border_color(rgb(p.line))
            .child(
                self.movie_button(p, "movie-back", "返回创作", Self::leave_movie, cx)
                    .child(glyph(I::ArrowLeft, 16.))
                    .when(width >= 500., |b| b.child("返回创作")),
            )
            .child(glyph(I::Clapperboard, 16.).text_color(rgb(p.accent)))
            .child(div().font_weight(FontWeight::SEMIBOLD).child("生成视频"))
            .when(width >= 390. && self.movie.offline(), |r| {
                r.child(badge("离线练习", p.accent))
            })
            .child(gap())
            .when(supported, |r| r.child(self.movie_submit(p, cx)));
        if !supported {
            return root
                .child(header)
                .child(p.note("当前账号不支持生成视频。").p(px(18.)));
        }
        let panes = if layout.split {
            div().flex().items_start()
        } else {
            stack()
        };
        let body = stack()
            .w(px(layout.width))
            .gap(px(14.))
            .py(px(16.))
            .flex_shrink_0()
            .child(self.movie_status(p))
            .child(
                panes
                    .w_full()
                    .gap(px(16.))
                    .flex_shrink_0()
                    .child(self.movie_editor(layout, p, cx))
                    .child(self.movie_results(layout.results, p, cx)),
            );
        root.child(header).child(
            stack()
                .id("movie-body")
                .w_full()
                .flex_1()
                .min_h_0()
                .items_center()
                .overflow_y_scroll()
                .track_scroll(&self.movie_panel.scroll)
                .child(body),
        )
    }
}
