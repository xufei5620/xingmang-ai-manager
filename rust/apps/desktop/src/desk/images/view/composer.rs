use super::*;

#[derive(Clone, Copy)]
pub(super) struct Layout {
    pub(super) content: f32,
    pub(super) margin: f32,
    pub(super) editor: f32,
    pub(super) result: f32,
    pub(super) split: bool,
    pub(super) short: bool,
}

impl Layout {
    pub(super) fn new(width: f32, height: f32) -> Self {
        let pad = if width < 600. { 12. } else { 20. };
        let content = (width - 2. * pad).clamp(1., 1080.);
        let split = content >= 780.;
        let editor = if split {
            (content * 0.435).clamp(354., 438.)
        } else {
            content
        };
        let result = if split {
            content - editor - 16.
        } else {
            content
        };
        Self {
            content,
            margin: ((width - content) / 2.).max(0.),
            editor,
            result,
            split,
            short: height < 690.,
        }
    }
}

pub(super) fn valid_prompt(text: &str) -> bool {
    !text
        .trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
        .is_empty()
        && text.encode_utf16().take(MAX_PROMPT + 1).count() <= MAX_PROMPT
        && !text
            .bytes()
            .any(|b| b.is_ascii_control() && !matches!(b, b'\t' | b'\r' | b'\n'))
}

pub(super) fn same_request(a: &Request, b: &Request) -> bool {
    a.prompt.trim() == b.prompt.trim()
        && a.model == b.model
        && a.group == b.group
        && a.sources == b.sources
        && a.mask == b.mask
        && a.size.as_deref().unwrap_or("1024x1024") == b.size.as_deref().unwrap_or("1024x1024")
        && a.quality.unwrap_or_default() == b.quality.unwrap_or_default()
        && a.resolution.unwrap_or_default() == b.resolution.unwrap_or_default()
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

fn cost_note(session: &Session) -> &'static str {
    if session.offline() {
        "练习使用内置示例图，不会联网、扣费或写入作品库。"
    } else if session.sources.is_empty() {
        "图片由模型生成，按实际用量计费。"
    } else {
        "将一并提交参考图，按实际用量计费，费用可能更高。"
    }
}

impl Desk {
    pub(super) fn image_draft(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        let field = self.image_panel.prompt.read(cx);
        if field.is_composing() {
            return false;
        }
        let value = field.value();
        if value.len() > MAX_PROMPT * 3 {
            return false;
        }
        if self.images.request.prompt != value.as_str() {
            self.image_action(Action::Draft(value.to_string()), w, cx);
        }
        self.images.request.prompt == value.as_str()
    }

    fn repeating_image(&self) -> bool {
        self.image_panel
            .last
            .as_ref()
            .is_some_and(|prev| same_request(prev, &self.images.request))
    }

    fn allow_image_submit(&self, cx: &App) -> bool {
        let input = self.image_panel.prompt.read(cx).value();
        self.images.can_generate()
            && !self.images.models_busy()
            && self.image_size_valid(cx)
            && self.images.request.prompt == input.as_str()
            && valid_prompt(input.as_str())
    }

    pub(super) fn submit_image(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.image_ready()
            || self.image_panel.composing(cx)
            || self.images.busy()
            || !self.image_draft(w, cx)
        {
            return;
        }
        self.apply_image_size(w, cx);
        if !self.allow_image_submit(cx) {
            cx.notify();
            return;
        }
        if self.repeating_image() {
            self.image_panel.sheet = Some(Sheet::Repeat {
                acknowledged: false,
            });
            w.focus(&self.focus, cx);
            cx.notify();
        } else {
            self.generate_image(w, cx);
        }
    }

    pub(super) fn generate_image(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let repeat = matches!(
            self.image_panel.sheet,
            Some(Sheet::Repeat { acknowledged: true })
        );
        if !self.allow_image_submit(cx) || self.repeating_image() != repeat {
            self.close_image_sheet(w, cx);
            return;
        }
        self.image_panel.sheet = None;
        let submitted = self.images.request.clone();
        self.image_action(Action::Generate, w, cx);
        if self.images.stage.is_some() {
            self.image_panel.last = Some(submitted);
            self.image_panel.scroll.set_offset(Point::default());
            w.focus(&self.focus, cx);
        }
        cx.notify();
    }

    fn image_submit_button(&self, p: Palette, cx: &Context<Self>) -> Div {
        let holder = row().flex_shrink_0();
        if self.images.can_stop() {
            return holder.child(
                self.image_button(
                    p.danger(),
                    "images-stop",
                    "停止等待图片生成",
                    |s, w, c| {
                        if s.images.can_stop() {
                            s.image_panel.sheet = Some(Sheet::Stop {
                                id: s.images.request.request_id.clone(),
                                acknowledged: false,
                            });
                            w.focus(&s.focus, c);
                            c.notify();
                        }
                    },
                    cx,
                )
                .child(glyph(I::Square, 13.))
                .child("停止"),
            );
        }
        let label = if self.images.busy() {
            "处理中"
        } else if self.repeating_image() {
            "重新生成"
        } else if !self.images.sources.is_empty() {
            "按图修改"
        } else {
            "生成图片"
        };
        if self.allow_image_submit(cx) {
            holder.child(
                self.image_button(p.primary(), "images-submit", label, Self::submit_image, cx)
                    .child(glyph(I::WandSparkles, 15.))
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
                    .text_color(rgb(p.muted))
                    .bg(rgb(p.hover))
                    .child(glyph(I::WandSparkles, 15.))
                    .child(label),
            )
        }
    }

    fn image_editor(&self, p: Palette, layout: Layout, cx: &Context<Self>) -> Div {
        let session = &self.images;
        let panel = &self.image_panel;
        let prompt = panel.prompt.read(cx).value();
        let count = prompt.encode_utf16().count();
        let mut editor = card(p).w(px(layout.editor));
        let title = row()
            .w_full()
            .gap(px(6.))
            .child(glyph(I::Pen, 15.).text_color(rgb(p.accent)))
            .child(div().font_weight(FontWeight::SEMIBOLD).child("画面描述"))
            .child(gap())
            .child(
                p.note(format!("{count} / {MAX_PROMPT}"))
                    .text_color(rgb(if count > MAX_PROMPT { p.bad } else { p.muted })),
            );
        editor = editor.child(title);
        if session.busy() {
            let short = prompt.chars().take(180).collect::<String>();
            return editor
                .child(
                    div()
                        .text_size(px(13.))
                        .line_height(px(20.))
                        .child(if count > 180 {
                            format!("{short}…")
                        } else {
                            short
                        }),
                )
                .child(p.note(session.request.model.clone()).truncate())
                .child(p.note(cost_note(session)));
        }
        let input = Styled::max_h(
            Textarea::new(&panel.prompt).aria_label("图片描述"),
            px(if layout.short { 104. } else { 152. }),
        )
        .w_full()
        .text_size(px(14.))
        .font_family(FONT)
        .bg(rgb(p.input))
        .text_color(rgb(p.text))
        .rounded(px(9.));
        editor = editor.child(
            div()
                .rounded(px(9.))
                .border_1()
                // PressEnter has already handled submission. Keep the later
                // bubbling action from adding a newline to a rejected draft.
                .on_action(cx.listener(|s, key: &gpui_component::input::Enter, w, c| {
                    let field = s.image_panel.prompt.read(c);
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
                .border_color(rgb(if count > MAX_PROMPT { p.bad } else { p.border }))
                .child(input),
        );
        if count > MAX_PROMPT {
            editor = editor.child(
                p.note("图片描述过长，请缩短后再生成。")
                    .text_color(rgb(p.bad)),
            );
        } else if !prompt.trim().is_empty() && !valid_prompt(prompt.as_str()) {
            editor = editor.child(
                p.note("描述中有无法识别的字符，请修改后再生成。")
                    .text_color(rgb(p.bad)),
            );
        } else {
            editor = editor.child(p.note("Enter 生成，Shift + Enter 换行"));
        }
        editor = editor.child(self.image_model(p, cx));
        let cap = capability(&session.request.model);
        if cap.is_some_and(|cap| cap.supports_edits) || !session.sources.is_empty() {
            editor = editor.child(self.image_sources(p, cap, cx));
        } else if cap.is_some() {
            editor = editor.child(p.note("此模型仅支持文字生成图片。"));
        }
        editor = editor.child(div().w_full().h(px(1.)).bg(rgb(p.line)));
        if let Some(cap) = cap {
            editor = editor.child(self.image_options(p, cap, cx));
        } else if session.models_busy() {
            editor = editor.child(p.note("正在读取图片模型…"));
        } else {
            editor = editor.child(p.note("请先选择可用的图片模型。").text_color(rgb(p.warn)));
        }
        editor.child(p.note(cost_note(session)).text_color(rgb(p.detail)))
    }

    pub(in crate::desk) fn images_page(
        &self,
        width: f32,
        height: f32,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let p = Palette::new(self.light);
        let layout = Layout::new(width, height);
        let root = stack()
            .id("images-page")
            .min_h_0()
            .flex_1()
            .w_full()
            .overflow_hidden()
            .bg(rgb(p.bg))
            .text_color(rgb(p.text));
        if !self.image_current(&self.images.stamp) {
            return root.child(p.note("正在切换图片工作区…").p(px(16.)));
        }
        if let Some(sheet) = &self.image_panel.sheet {
            return root.child(self.image_sheet(sheet, layout, height, p, cx));
        }

        let header = row()
            .w_full()
            .flex_shrink_0()
            .gap(px(8.))
            .px(px(layout.margin))
            .py(px(10.))
            .border_b_1()
            .border_color(rgb(p.line))
            .child(
                self.image_button(p, "images-back", "返回创作", Self::leave_images, cx)
                    .child(glyph(I::ArrowLeft, 16.))
                    .when(width >= 500., |b| b.child("返回创作")),
            )
            .child(div().font_weight(FontWeight::SEMIBOLD).child("生成图片"))
            .when(width >= 390. && self.images.offline(), |r| {
                r.child(badge("离线练习", p.accent))
            })
            .child(gap())
            .when(
                !self.images.offline() && self.images.transfer.is_none(),
                |r| {
                    r.child(
                        self.image_button(
                            p,
                            "images-library",
                            "查看素材库",
                            |s, w, c| {
                                s.leave_images(w, c);
                                s.open_assets(w, c);
                            },
                            cx,
                        )
                        .tooltip(|w, c| Tooltip::new("查看素材库").build(w, c))
                        .child(glyph(I::FolderOpen, 15.))
                        .when(width >= 420., |b| b.child("查看素材库")),
                    )
                },
            )
            .child(self.image_submit_button(p, cx));
        let mut body = stack()
            .w(px(layout.content))
            .flex_shrink_0()
            .gap(px(14.))
            .py(px(16.));
        body = body.child(self.image_progress(p, cx));
        let panes = if layout.split {
            div().flex().items_start()
        } else {
            stack()
        };
        body = body.child(
            panes
                .w_full()
                .gap(px(16.))
                .flex_shrink_0()
                .child(self.image_editor(p, layout, cx))
                .child(self.image_results(p, layout, cx)),
        );
        root.child(header).child(
            stack()
                .id("images-body")
                .w_full()
                .flex_1()
                .min_h_0()
                .items_center()
                .overflow_y_scroll()
                .track_scroll(&self.image_panel.scroll)
                .child(body),
        )
    }
}
