//! The asset controller owns queries, login checks, and all disk operations.
//! Rendering consumes one page of observations and predecoded images only.
use super::*;
use settings::Colors;

mod detail;
mod filters;
mod grid;
#[cfg(all(test, feature = "ui-tests"))]
mod tests;

struct Library<'a, 'b> {
    desk: &'a Desk,
    cx: &'a Context<'b, Desk>,
    colors: Colors,
    width: f32,
}

impl Desk {
    pub(in crate::desk) fn assets_view(&self, width: f32, cx: &Context<Self>) -> Div {
        if !self.assets.current(&self.asset_scope()) {
            return div().child("正在切换素材库…");
        }
        let library = Library {
            desk: self,
            cx,
            colors: Colors(self.light),
            width,
        };
        let state = &self.assets;
        let current = state.selected.and_then(|index| {
            let page = state.page.as_ref()?;
            Some((index, page.items.get(index)?))
        });
        let mut root = stack()
            .w_full()
            .min_w_0()
            .gap(px(14.))
            .text_color(rgb(library.colors.text()))
            .child(library.header(current.is_some()));
        if state.offline() {
            root = root.child(library.note(
                I::Info,
                "离线练习只使用示例图片，切换账号或关闭工作台后清除。",
            ));
        }
        if let Some(text) = state.busy.or(state.message) {
            root = root.child(
                library
                    .note(
                        if state.busy.is_some() {
                            I::Clock
                        } else {
                            I::Info
                        },
                        text,
                    )
                    .bg(rgb(library.colors.soft()))
                    .px(px(10.))
                    .py(px(6.))
                    .rounded(px(7.)),
            );
        }
        if let Some((index, asset)) = current {
            return root.child(library.detail(index, asset));
        }
        let root = root.child(library.filters());
        // Do not present an earlier empty page as the answer to a new query.
        if state.busy.is_some() && state.page.as_ref().is_none_or(|p| p.items.is_empty()) {
            return root;
        }
        root.child(library.results())
    }
}

impl Library<'_, '_> {
    fn action(&self, id: impl Into<ElementId>, action: AssetAction) -> Stateful<Div> {
        if self.desk.assets.busy.is_some()
            && !matches!(action, AssetAction::Back | AssetAction::ClosePreview)
        {
            return row()
                .id(id)
                .role(Role::Button)
                .opacity(0.55)
                .text_size(px(13.))
                .rounded(px(8.))
                .flex_shrink_0();
        }
        self.colors
            .interactive(bare_action(
                id,
                move |s, w, c| s.asset_action(action, w, c),
                self.cx,
            ))
            .focus_visible({
                let c = self.colors;
                move |s| s.border_color(rgb(c.accent()))
            })
    }

    fn button(
        &self,
        id: impl Into<ElementId>,
        action: AssetAction,
        icon: I,
        title: &'static str,
    ) -> Stateful<Div> {
        let c = self.colors;
        self.action(id, action)
            .aria_label(title)
            .h(px(33.))
            .px(px(10.))
            .gap(px(6.))
            .justify_center()
            .border_1()
            .border_color(rgb(c.pick(0xd6dae1, 0x41454d)))
            .bg(rgb(c.panel()))
            .child(glyph(icon, 15.))
            .child(title)
    }

    // AGY's grid and detail views share a single image well. Pictures here
    // already passed the native decoder, so the UI never resolves a URL.
    fn image_well(
        &self,
        image: Option<&Arc<RenderImage>>,
        height: f32,
        fit: ObjectFit,
        missing: &'static str,
    ) -> Div {
        let c = self.colors;
        let well = stack()
            .w_full()
            .h(px(height))
            .items_center()
            .justify_center()
            .rounded(px(8.))
            .overflow_hidden()
            .bg(rgb(c.pick(0xf3f0e9, 0x1c1f28)));
        if let Some(image) = image {
            return well.child(img(image.clone()).size_full().object_fit(fit));
        }
        well.gap(px(5.))
            .child(glyph(I::ImageOff, 20.).text_color(rgb(c.detail())))
            .child(c.note(missing))
    }

    fn input(&self, field: &Entity<InputState>, title: &'static str) -> Input {
        let c = self.colors;
        Styled::h(
            Input::new(field)
                .aria_label(title)
                .disabled(self.desk.assets.busy.is_some() && field != &self.desk.assets.search)
                .tab_index(0),
            px(35.),
        )
        .w_full()
        .font_family(FONT)
        .text_size(px(13.))
        .rounded(px(8.))
        .text_color(rgb(c.text()))
        .border_1()
        .border_color(rgb(c.pick(0xd6dae1, 0x41454d)))
        .bg(rgb(c.pick(0xffffff, 0x101116)))
    }

    fn note(&self, icon: I, text: impl IntoElement) -> Div {
        row()
            .gap(px(7.))
            .child(glyph(icon, 15.).text_color(rgb(self.colors.gold())))
            .child(self.colors.note(text).flex_1().min_w_0())
    }

    fn header(&self, preview: bool) -> Div {
        let c = self.colors;
        let state = &self.desk.assets;
        let (id, back, label, title) = if preview {
            (
                "assets-close-preview",
                AssetAction::ClosePreview,
                "返回列表",
                "图片详情",
            )
        } else {
            ("assets-back", AssetAction::Back, "返回创作", "素材库")
        };
        let head = row()
            .gap(px(10.))
            .child(
                self.action(id, back)
                    .aria_label(label)
                    .px(px(5.))
                    .h(px(32.))
                    .gap(px(4.))
                    .text_color(rgb(c.detail()))
                    .child(glyph(I::ChevronLeft, 15.))
                    .child(label),
            )
            .child(heading(title));
        if preview {
            return head.when(self.width >= 440., |r| {
                r.child(gap()).child(c.note("Esc 返回列表"))
            });
        }
        let actions = row()
            .gap(px(8.))
            .child(self.button("assets-refresh", AssetAction::Refresh, I::RefreshCw, "刷新"))
            .when(!state.offline(), |r| {
                r.child(
                    self.button(
                        "assets-import",
                        AssetAction::Import,
                        I::ImagePlus,
                        "导入图片",
                    )
                    .bg(rgb(c.soft()))
                    .text_color(rgb(c.gold())),
                )
            });
        row()
            .flex_wrap()
            .justify_between()
            .gap(px(8.))
            .child(head)
            .child(actions)
    }
}

fn origin(source: Source) -> &'static str {
    match source {
        Source::Generated => "AI 生成",
        Source::Imported => "本地导入",
        Source::Legacy => "历史素材",
    }
}

fn format_name(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "JPEG",
        "image/webp" => "WebP",
        "image/png" => "PNG",
        _ => "图片",
    }
}
