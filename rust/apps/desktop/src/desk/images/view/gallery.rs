use super::composer::{Layout, card};
use super::*;

const EXAMPLES: [(&str, &str); 3] = [
    (
        "山水插画",
        "清晨的江面，远山沉在薄雾中，一叶扁舟划开涟漪。水墨插画，画面右侧留白。",
    ),
    (
        "产品摄影",
        "浅灰色的陶瓷杯放在橡木桌上，午后的光穿过百叶窗，近景静物摄影。",
    ),
    (
        "旅行海报",
        "海边小城的夏日旅行海报，白色灯塔，靛蓝海面和一艘红帆船，丝网印刷质感。",
    ),
];

fn group(session: &Session, source: bool) -> &[Asset] {
    if source {
        &session.sources
    } else {
        &session.assets
    }
}

pub(super) fn position(session: &Session, source: bool, id: &str) -> Option<usize> {
    group(session, source)
        .iter()
        .position(|asset| asset.id == id)
}

pub(super) fn step(index: usize, count: usize, forward: bool) -> Option<usize> {
    if index >= count {
        None
    } else if forward {
        Some((index + 1) % count)
    } else {
        Some(index.checked_sub(1).unwrap_or(count - 1))
    }
}

impl Desk {
    pub(in crate::desk) fn sync_image_previews(&mut self, w: &mut Window) {
        let panel = &mut self.image_panel;
        if !panel.open {
            panel.clear_textures(w);
            return;
        }
        // Use the decoded, orientation-corrected preview, never the full file.
        // Reusing a result as a reference shares its existing texture.
        let pictures = self
            .images
            .sources
            .iter()
            .chain(&self.images.assets)
            .map(|a| &a.picture);
        panel.previews.retain(|id, texture| {
            if pictures.clone().any(|image| image.id() == id) {
                true
            } else {
                let _ = w.drop_image(texture.clone());
                false
            }
        });
        for picture in pictures {
            if !panel.previews.contains_key(picture.id()) {
                panel
                    .previews
                    .insert(picture.id().into(), preview_image(picture));
            }
        }
    }

    fn show_image_preview(
        &mut self,
        source: bool,
        index: usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(asset) = group(&self.images, source).get(index) else {
            return;
        };
        self.image_panel.sheet = Some(Sheet::Preview {
            source,
            id: asset.id.clone(),
        });
        w.focus(&self.focus, cx);
        cx.notify();
    }

    pub(super) fn step_image_preview(&mut self, forward: bool, cx: &mut Context<Self>) {
        if let Some(Sheet::Preview { source, id }) = &mut self.image_panel.sheet {
            let assets = group(&self.images, *source);
            if let Some(i) = position(&self.images, *source, id)
                && let Some(next) = step(i, assets.len(), forward)
            {
                id.clone_from(&assets[next].id);
                cx.notify();
            }
        }
    }

    fn picture_frame(&self, asset: &Asset, height: f32, p: Palette) -> Div {
        let frame = row()
            .w_full()
            .min_w_0()
            .h(px(height))
            .justify_center()
            .bg(rgb(p.rail))
            .rounded(px(9.))
            .overflow_hidden();
        if let Some(texture) = self.image_panel.previews.get(asset.picture.id()) {
            frame.child(
                img(texture.clone())
                    .size_full()
                    .object_fit(ObjectFit::Contain),
            )
        } else {
            frame.child(glyph(I::ImageOff, 19.).text_color(rgb(p.muted)))
        }
    }

    pub(super) fn image_sources(
        &self,
        p: Palette,
        cap: Option<Capability>,
        cx: &Context<Self>,
    ) -> Div {
        let count = self.images.sources.len();
        let allow = cap.is_some_and(|cap| cap.supports_edits);
        let mut toolbar = row()
            .w_full()
            .flex_wrap()
            .gap(px(6.))
            .child(p.note(format!("参考图  {count} / {MAX_REFERENCES}")));
        if allow && count < MAX_REFERENCES {
            let label = if self.images.offline() {
                "示例参考图"
            } else {
                "添加参考图"
            };
            toolbar = toolbar.child(
                self.image_button(
                    p,
                    "images-attach",
                    label,
                    |s, w, c| s.image_action(Action::Attach, w, c),
                    cx,
                )
                .bg(rgb(p.rail))
                .child(glyph(I::ImagePlus, 14.))
                .child(label),
            );
            if !self.images.offline() {
                toolbar = toolbar.child(
                    self.image_button(
                        p,
                        "images-paste",
                        "从剪贴板粘贴参考图",
                        |s, w, c| s.image_action(Action::Paste, w, c),
                        cx,
                    )
                    .child("粘贴图片"),
                );
            }
        }
        let mut body = stack().w_full().gap(px(7.)).child(toolbar);
        if !allow {
            body = body.child(
                p.note("此模型不支持改图，请更换模型或移除参考图。")
                    .text_color(rgb(p.bad)),
            );
        }
        if count > 0 {
            let mut tiles = row().w_full().gap(px(8.)).flex_wrap();
            for (i, asset) in self.images.sources.iter().enumerate() {
                let (w, h) = asset.picture.size();
                let label = format!("查看参考图 {}，{w} × {h}", i + 1);
                let preview = self
                    .image_button(
                        p,
                        ("images-reference", i),
                        label,
                        move |s, w, c| s.show_image_preview(true, i, w, c),
                        cx,
                    )
                    .p(px(0.))
                    .w(px(72.))
                    .h(px(64.))
                    .child(self.picture_frame(asset, 62., p));
                let remove = self
                    .image_button(
                        p,
                        ("images-remove", i),
                        format!("移除参考图 {}", i + 1),
                        move |s, w, c| s.image_action(Action::RemoveSource(i), w, c),
                        cx,
                    )
                    .h(px(24.))
                    .w_full()
                    .text_size(px(11.5))
                    .child(glyph(I::X, 12.))
                    .child("移除");
                tiles = tiles.child(stack().w(px(72.)).gap(px(2.)).child(preview).child(remove));
            }
            body = body.child(tiles);
        }
        if !self.images.offline() {
            body = body
                .child(p.note("可选 PNG、JPEG 或静态 WebP。每张最多 20 MiB，合计最多 64 MiB。"));
        }
        body
    }

    fn image_result_actions(
        &self,
        index: usize,
        asset: &Asset,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let mut actions = row().w_full().flex_wrap().gap(px(4.));
        if self.images.busy() {
            return actions;
        }
        let already = self.images.sources.iter().any(|s| s.id == asset.id);
        if already {
            actions = actions.child(p.note("已用作参考图"));
        } else if self.images.sources.len() < MAX_REFERENCES
            && capability(&self.images.request.model).is_some_and(|cap| cap.supports_edits)
        {
            actions = actions.child(
                self.image_button(
                    p,
                    ("images-reuse", index),
                    "基于此图继续编辑",
                    move |s, w, c| {
                        if let Some(asset) = s.images.assets.get(index) {
                            s.image_action(Action::UseAsset(asset.id.clone()), w, c);
                            s.image_panel.scroll.set_offset(Point::default());
                            s.close_image_sheet(w, c);
                        }
                    },
                    cx,
                )
                .bg(rgb(p.soft))
                .text_color(rgb(p.accent))
                .child(glyph(I::ImagePlus, 14.))
                .child("用作参考图"),
            );
        }
        if !self.images.offline() {
            for (key, icon, label, copy) in [
                ("images-copy", I::Copy, "复制图片", true),
                ("images-export", I::Download, "另存图片", false),
            ] {
                actions = actions.child(
                    self.image_button(
                        p,
                        (key, index),
                        label,
                        move |s, w, c| {
                            if let Some(asset) = s.images.assets.get(index) {
                                let id = asset.id.clone();
                                s.image_panel.sheet = None;
                                s.image_action(
                                    if copy {
                                        Action::Copy(id)
                                    } else {
                                        Action::Export(id)
                                    },
                                    w,
                                    c,
                                );
                            }
                        },
                        cx,
                    )
                    .child(glyph(icon, 14.))
                    .child(label),
                );
            }
        }
        actions
    }

    fn image_empty(&self, p: Palette, short: bool, cx: &Context<Self>) -> Div {
        let mut view =
            stack()
                .items_center()
                .gap(px(10.))
                .py(px(if short { 20. } else { 36. }))
                .child(branding::logo(42., !self.light))
                .child(div().font_weight(FontWeight::SEMIBOLD).child(
                    if self.images.stage.is_some() {
                        self.images.status()
                    } else {
                        "生成的图片将在这里显示"
                    },
                ));
        if self.images.busy() || !self.image_panel.prompt.read(cx).value().trim().is_empty() {
            return view;
        }
        let mut examples = row().w_full().justify_center().flex_wrap().gap(px(6.));
        for (i, (label, prompt)) in EXAMPLES.into_iter().enumerate() {
            examples = examples.child(
                self.image_button(
                    p,
                    ("images-example", i),
                    format!("填入{label}示例"),
                    move |s, w, c| {
                        let field = &s.image_panel.prompt;
                        if field.read(c).value().trim().is_empty() {
                            field.update(c, |f, c| f.set_value(prompt, w, c));
                            s.image_draft(w, c);
                            s.image_panel.scroll.set_offset(Point::default());
                            s.focus_image_prompt(w, c);
                            c.notify();
                        }
                    },
                    cx,
                )
                .bg(rgb(p.rail))
                .child(label),
            );
        }
        view = view.child(p.note("选一句示例，改成你想要的画面。"));
        view.child(examples)
    }

    pub(super) fn image_results(&self, p: Palette, layout: Layout, cx: &Context<Self>) -> Div {
        let images = &self.images.assets;
        let mut gallery = card(p).w(px(layout.result));
        if images.is_empty() {
            return gallery.child(self.image_empty(p, layout.short, cx));
        }
        let name = if self.images.offline() {
            "练习示例"
        } else {
            "最近一次出图"
        };
        gallery = gallery.child(
            row()
                .w_full()
                .gap(px(8.))
                .child(div().font_weight(FontWeight::SEMIBOLD).child(name))
                .child(gap())
                .child(p.note(format!("共 {} 张", images.len()))),
        );
        let two = images.len() > 1 && layout.result >= 528.;
        let width = if two {
            (layout.result - 42.) * 0.5
        } else {
            layout.result - 30.
        };
        let height = if two {
            184.
        } else {
            width.clamp(150., if layout.short { 234. } else { 320. })
        };
        let mut tiles = row().items_start().w_full().gap(px(10.)).flex_wrap();
        for (i, asset) in images.iter().enumerate() {
            let (w, h) = asset.picture.size();
            let thumb = self
                .image_button(
                    p,
                    ("images-preview", i),
                    format!("查看生成图片 {}，{w} × {h}", i + 1),
                    move |s, w, c| s.show_image_preview(false, i, w, c),
                    cx,
                )
                .p(px(0.))
                .w_full()
                .h(px(height))
                .child(self.picture_frame(asset, height, p));
            let mut tile = stack()
                .w(px(width.max(1.)))
                .gap(px(5.))
                .child(thumb)
                .child(
                    row()
                        .w_full()
                        .gap(px(4.))
                        .child(p.note(format!("第 {} 张", i + 1)))
                        .child(gap())
                        .child(p.note(format!("{w} × {h}"))),
                )
                .child(self.image_result_actions(i, asset, p, cx));
            if let Some(id) = &asset.relay_request_id {
                tile = tile.child(p.note(format!("请求编号  {id}")));
            }
            tiles = tiles.child(tile);
        }
        gallery.child(tiles)
    }

    pub(super) fn preview_sheet(
        &self,
        source: bool,
        id: &str,
        height: f32,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let assets = group(&self.images, source);
        let Some(i) = position(&self.images, source, id) else {
            return p.note("当前图片已变化，请返回后重新选择。");
        };
        let asset = &assets[i];
        let (width, h) = asset.picture.size();
        let mut controls = row().w_full().flex_wrap().justify_center().gap(px(10.));
        if assets.len() > 1 {
            controls = controls.child(
                self.image_button(
                    p,
                    "images-prev",
                    "上一张图片",
                    |s, _, c| s.step_image_preview(false, c),
                    cx,
                )
                .child(glyph(I::ChevronLeft, 15.))
                .child("上一张"),
            );
        }
        controls = controls.child(p.note(format!("{} / {}    {width} × {h}", i + 1, assets.len())));
        if assets.len() > 1 {
            controls = controls.child(
                self.image_button(
                    p,
                    "images-next",
                    "下一张图片",
                    |s, _, c| s.step_image_preview(true, c),
                    cx,
                )
                .child("下一张")
                .child(glyph(I::ChevronRight, 15.)),
            );
        }
        stack()
            .gap(px(10.))
            .child(self.picture_frame(asset, (height - 302.).clamp(140., 690.), p))
            .child(controls)
            .when(!source, |v| {
                v.child(self.image_result_actions(i, asset, p, cx))
            })
    }
}
