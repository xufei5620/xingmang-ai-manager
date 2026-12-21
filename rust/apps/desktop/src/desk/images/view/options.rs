use super::*;

const MODEL_PAGE: usize = 12;
const COMMON_SIZES: &[&str] = &["1024x1024", "1536x1024", "1024x1536"];

pub(super) fn custom_size(policy: SizePolicy, width: &str, height: &str) -> Option<String> {
    let SizePolicy::Divisible { min, max, divisor } = policy else {
        return None;
    };
    let axis = |s: &str| {
        if !(3..=4).contains(&s.len()) || !s.bytes().all(|n| n.is_ascii_digit()) {
            return None;
        }
        let n = s.parse::<u32>().ok()?;
        ((min..=max).contains(&n) && divisor != 0 && n.is_multiple_of(divisor)).then_some(n)
    };
    Some(format!("{}x{}", axis(width)?, axis(height)?))
}

pub(super) fn sizes(policy: SizePolicy) -> Vec<&'static str> {
    match policy {
        SizePolicy::Auto => Vec::new(),
        SizePolicy::Presets(values) => values.to_vec(),
        SizePolicy::Divisible { .. } => COMMON_SIZES
            .iter()
            .copied()
            .filter(|s| {
                s.split_once('x')
                    .is_some_and(|(w, h)| custom_size(policy, w, h).is_some())
            })
            .collect(),
    }
}

fn quality_label(quality: Quality) -> &'static str {
    match quality {
        Quality::Low => "低",
        Quality::Medium => "中",
        Quality::High => "高",
        Quality::Auto => "自动",
    }
}

fn selected(button: Stateful<Div>, active: bool, p: Palette) -> Stateful<Div> {
    button
        .aria_selected(active)
        .rounded(px(7.))
        .border_1()
        .border_color(rgb(if active { p.user_line } else { p.line }))
        .bg(rgb(if active { p.soft } else { p.panel }))
        .text_color(rgb(if active { p.accent } else { p.detail }))
        .when(active, |b| {
            b.font_weight(FontWeight::SEMIBOLD)
                .child(glyph(I::Check, 13.))
        })
}

impl Desk {
    fn custom_dimensions(&self, policy: SizePolicy, cx: &App) -> Option<String> {
        custom_size(
            policy,
            self.image_panel.width.read(cx).value().as_str(),
            self.image_panel.height.read(cx).value().as_str(),
        )
    }

    pub(super) fn image_size_valid(&self, cx: &App) -> bool {
        let Some(cap) = capability(&self.images.request.model) else {
            return false;
        };
        !self.image_panel.custom
            || !matches!(cap.sizes, SizePolicy::Divisible { .. })
            || self.custom_dimensions(cap.sizes, cx).is_some_and(|value| {
                value == self.images.request.size.as_deref().unwrap_or("1024x1024")
            })
    }

    // Keep an incomplete edit in the two fields, never replace the user's
    // dimensions with an earlier valid size when Enter is pressed.
    pub(super) fn apply_image_size(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.image_panel.custom
            && !self.images.busy()
            && let Some(cap) = capability(&self.images.request.model)
            && let Some(value) = self.custom_dimensions(cap.sizes, cx)
            && self.images.request.size.as_deref() != Some(value.as_str())
        {
            self.image_action(Action::SetSize(Some(value)), w, cx);
        }
    }

    fn choose_custom_size(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.images.busy() {
            return;
        }
        let s = self.images.request.size.as_deref().unwrap_or("1024x1024");
        let (width, height) = s.split_once('x').unwrap_or(("1024", "1024"));
        let panel = &mut self.image_panel;
        panel.custom = true;
        for (field, value) in [(&panel.width, width), (&panel.height, height)] {
            field.update(cx, |f, c| f.set_value(value.to_owned(), w, c));
        }
        panel.width.update(cx, |f, c| {
            f.focus(w, c);
            f.select_all(w, c);
        });
        cx.notify();
    }

    pub(super) fn image_options(&self, p: Palette, cap: Capability, cx: &Context<Self>) -> Div {
        let req = &self.images.request;
        let current = req.size.as_deref().unwrap_or("1024x1024");
        let custom = self.image_panel.custom && matches!(cap.sizes, SizePolicy::Divisible { .. });
        let mut options = stack().gap(px(8.)).w_full().min_w_0();
        if cap.sizes == SizePolicy::Auto {
            options = options.child(p.note("此模型会自动决定图片尺寸。"));
        } else {
            let mut buttons = row().flex_wrap().gap(px(6.)).w_full();
            for (index, size) in sizes(cap.sizes).into_iter().enumerate() {
                let label = size.replace('x', " × ");
                let button = self.image_button(
                    p,
                    ("images-size", index),
                    format!("尺寸 {label}"),
                    move |s, w, c| {
                        if !s.images.busy() {
                            s.image_panel.custom = false;
                            s.image_action(Action::SetSize(Some(size.into())), w, c);
                        }
                    },
                    cx,
                );
                buttons =
                    buttons.child(selected(button, !custom && current == size, p).child(label));
            }
            if matches!(cap.sizes, SizePolicy::Divisible { .. }) {
                let button = self.image_button(
                    p,
                    "images-custom",
                    "自定义尺寸",
                    Self::choose_custom_size,
                    cx,
                );
                buttons = buttons.child(selected(button, custom, p).child("自定义"));
            }
            options = options.child(p.note("尺寸")).child(buttons);
        }
        if custom && let SizePolicy::Divisible { min, max, divisor } = cap.sizes {
            let panel = &self.image_panel;
            let valid = self.custom_dimensions(cap.sizes, cx).is_some();
            options = options
                .child(
                    row()
                        .w_full()
                        .gap(px(6.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(p.input(&panel.width, "图片宽度")),
                        )
                        .child(p.note("×"))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(p.input(&panel.height, "图片高度")),
                        )
                        .child(p.note("像素")),
                )
                .child(
                    p.note(format!(
                        "宽和高均为 {min} 至 {max} 之间的 {divisor} 的倍数。"
                    ))
                    .text_color(rgb(if valid { p.muted } else { p.bad })),
                );
        }
        if !cap.qualities.is_empty() {
            let mut buttons = row().flex_wrap().gap(px(6.)).w_full();
            for (index, &quality) in cap.qualities.iter().enumerate() {
                let label = quality_label(quality);
                let button = self.image_button(
                    p,
                    ("images-quality", index),
                    format!("画质{label}"),
                    move |s, w, c| s.image_action(Action::SetQuality(quality), w, c),
                    cx,
                );
                buttons = buttons.child(
                    selected(button, req.quality.unwrap_or_default() == quality, p)
                        .min_w(px(48.))
                        .child(label),
                );
            }
            options = options.child(p.note("画质")).child(buttons);
        }
        if cap.resolutions.len() > 1 {
            let mut buttons = row().flex_wrap().gap(px(6.)).w_full();
            for (index, &resolution) in cap.resolutions.iter().enumerate() {
                let label = resolution.as_str();
                let button = self.image_button(
                    p,
                    ("images-resolution", index),
                    format!("分辨率 {label}"),
                    move |s, w, c| s.image_action(Action::SetResolution(resolution), w, c),
                    cx,
                );
                buttons = buttons.child(
                    selected(
                        button,
                        req.resolution.unwrap_or(Resolution::K1) == resolution,
                        p,
                    )
                    .min_w(px(56.))
                    .child(label),
                );
            }
            options = options.child(p.note("分辨率")).child(buttons);
        }
        options
    }

    fn show_image_models(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.images.busy() {
            return;
        }
        self.image_draft(w, cx);
        self.image_panel.sheet = Some(Sheet::Models);
        self.image_panel.model_page = 0;
        self.image_panel.list.scroll_to_item(0);
        self.image_panel.search.update(cx, |f, c| {
            f.set_value("", w, c);
            f.focus(w, c);
        });
        cx.notify();
    }

    pub(super) fn image_model(&self, p: Palette, cx: &Context<Self>) -> Div {
        let r = &self.images.request;
        let title = if r.model.is_empty() {
            "选择图片模型"
        } else {
            r.model.as_str()
        };
        let mut bar = stack().gap(px(4.)).min_w_0().w_full().child(
            self.image_button(
                p,
                "images-model",
                "选择图片模型和分组",
                Self::show_image_models,
                cx,
            )
            .w_full()
            .h(px(36.))
            .border_1()
            .border_color(rgb(p.line))
            .child(glyph(I::Box, 15.))
            .child(div().flex_1().min_w_0().truncate().child(title.to_owned()))
            .child(glyph(I::ChevronDown, 15.)),
        );
        if !r.group.is_empty() {
            bar = bar.child(p.note(format!("当前分组 · {}", r.group)).truncate());
        }
        bar
    }

    pub(super) fn model_sheet(&self, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.images;
        let query = self
            .image_panel
            .search
            .read(cx)
            .value()
            .trim()
            .to_lowercase();
        let matches = session
            .choices
            .iter()
            .enumerate()
            .filter(|(_, (group, model))| {
                query.is_empty()
                    || model.to_lowercase().contains(&query)
                    || group.to_lowercase().contains(&query)
            })
            .collect::<Vec<_>>();
        let pages = matches.len().div_ceil(MODEL_PAGE).max(1);
        let page = self.image_panel.model_page.min(pages - 1);
        let mut body = stack()
            .w_full()
            .gap(px(10.))
            .child(p.input(&self.image_panel.search, "搜索图片模型或分组"));
        let mut actions = row().w_full().gap(px(6.));
        if session.models_busy() {
            actions = actions.child(p.note("正在读取模型…"));
        } else {
            actions = actions.child(
                self.image_button(
                    p,
                    "images-refresh",
                    "刷新模型列表",
                    |s, w, c| s.image_action(Action::RefreshModels, w, c),
                    cx,
                )
                .child(glyph(I::RefreshCw, 14.))
                .child("刷新"),
            );
        }
        if pages > 1 {
            actions = actions.child(gap());
            for (next, icon, label, key) in [
                (
                    page.checked_sub(1),
                    I::ChevronLeft,
                    "上一页",
                    "images-model-prev",
                ),
                (
                    (page + 1 < pages).then_some(page + 1),
                    I::ChevronRight,
                    "下一页",
                    "images-model-next",
                ),
            ] {
                if let Some(next) = next {
                    actions = actions.child(
                        self.image_button(
                            p,
                            key,
                            label,
                            move |s, _, c| {
                                s.image_panel.model_page = next;
                                s.image_panel.list.scroll_to_item(0);
                                c.notify();
                            },
                            cx,
                        )
                        .child(glyph(icon, 15.)),
                    );
                }
                if key == "images-model-prev" {
                    actions = actions.child(p.note(format!("{} / {pages}", page + 1)));
                }
            }
        }
        body = body.child(actions);
        if !session.models_busy() && matches.is_empty() {
            let label = if query.is_empty() {
                "当前没有可用的图片模型，请刷新后重试。"
            } else {
                "未找到匹配的模型或分组。"
            };
            body = body.child(p.note(label));
        }
        if session.choices.is_empty()
            && let Some(message) = &session.notice
        {
            body = body.child(p.note(message.clone()).text_color(rgb(p.warn)));
        }
        for (index, (group, model)) in matches.into_iter().skip(page * MODEL_PAGE).take(MODEL_PAGE)
        {
            let active = &session.request.group == group && &session.request.model == model;
            let text = stack()
                .min_w_0()
                .flex_1()
                .child(div().truncate().child(model.clone()))
                .child(p.note(group.clone()).truncate());
            let button = self.image_button(
                p,
                ("images-model-choice", index),
                format!("{model}，{group}"),
                move |s, w, c| {
                    if s.images.models_busy() || s.images.busy() {
                        return;
                    }
                    if let Some((group, model)) = s.images.choices.get(index).cloned() {
                        let changed = s.images.request.model != model;
                        s.image_action(Action::SetModel(group, model), w, c);
                        if changed {
                            s.image_panel.custom = false;
                        }
                        s.close_image_sheet(w, c);
                    }
                },
                cx,
            );
            body = body.child(selected(button, active, p).h(px(54.)).w_full().child(text));
        }
        body
    }
}
