use super::*;
use filters::has_filters;

const GUTTER: f32 = 12.;
const TILE: f32 = 196.;

fn layout(width: f32) -> (usize, f32) {
    let columns = (((width + GUTTER) / (TILE + GUTTER)).floor() as usize).clamp(1, 4);
    let cell = (width - GUTTER * (columns - 1) as f32) / columns as f32;
    (columns, cell)
}

fn empty_copy(query: &Query, incomplete: bool) -> (&'static str, &'static str) {
    if incomplete {
        return (
            "部分素材未能读取",
            "请检查项目和图片是否可用，再刷新素材库。",
        );
    }
    if has_filters(query) {
        return ("没有匹配的图片", "换个关键词，或清除筛选后再试。");
    }
    match query.view {
        View::All => (
            "素材库里还没有图片",
            "图片入库后，可以在这里预览、收藏和整理。",
        ),
        View::Favorites => ("还没有收藏", "在全部图片中点「收藏」，图片就会出现在这里。"),
        View::Recent => ("暂无使用记录", "使用过的图片会出现在这里。"),
        View::Trash => ("回收站是空的", "移入回收站的图片可以在这里恢复。"),
    }
}

impl Library<'_, '_> {
    pub(super) fn results(&self) -> Div {
        let state = &self.desk.assets;
        let c = self.colors;
        let Some(page) = &state.page else {
            return c
                .card()
                .items_center()
                .gap(px(10.))
                .py(px(36.))
                .child(glyph(I::ImageOff, 26.).text_color(rgb(c.gold())))
                .child("暂时无法读取素材库")
                .child(self.button(
                    "assets-retry",
                    AssetAction::Refresh,
                    I::RefreshCw,
                    "重新读取",
                ));
        };
        if page.items.is_empty() {
            let (title, help) = empty_copy(&state.query, page.incomplete);
            let (id, action, icon, label) = if page.incomplete {
                (
                    "assets-empty-retry",
                    AssetAction::Refresh,
                    I::RefreshCw,
                    "重新读取",
                )
            } else if has_filters(&state.query) {
                ("assets-empty-clear", AssetAction::Clear, I::X, "清除筛选")
            } else if state.query.view != View::All {
                (
                    "assets-empty-all",
                    AssetAction::View(View::All),
                    I::Layers,
                    "查看全部图片",
                )
            } else if state.offline() {
                (
                    "assets-example",
                    AssetAction::Example,
                    I::Sparkles,
                    "载入示例图片",
                )
            } else {
                (
                    "assets-empty-import",
                    AssetAction::Import,
                    I::ImagePlus,
                    "导入图片",
                )
            };
            return c
                .card()
                .gap(px(9.))
                .px(px(16.))
                .py(px(36.))
                .items_center()
                .child(
                    glyph(
                        if page.incomplete {
                            I::TriangleAlert
                        } else {
                            I::ImagePlus
                        },
                        27.,
                    )
                    .text_color(rgb(c.gold())),
                )
                .child(heading(title).text_size(px(16.)).text_center())
                .child(c.note(help).text_center())
                .child(
                    self.button(id, action, icon, label)
                        .mt(px(6.))
                        .bg(rgb(c.soft()))
                        .text_color(rgb(c.gold())),
                );
        }
        let (columns, cell_width) = layout(self.width);
        let count = format!(
            "第 {}–{} 张，共 {} 张",
            page.offset + 1,
            page.offset + page.items.len(),
            page.total
        );
        let pager = row()
            .gap(px(7.))
            .when(page.offset > 0, |r| {
                r.child(self.button(
                    "assets-prev",
                    AssetAction::Previous,
                    I::ChevronLeft,
                    "上一页",
                ))
            })
            .when(page.has_more, |r| {
                r.child(self.button("assets-next", AssetAction::Next, I::ChevronRight, "下一页"))
            });
        stack()
            .gap(px(GUTTER))
            .when(page.incomplete, |d| {
                d.child(self.note(
                    I::TriangleAlert,
                    "部分项目或图片无法读取，以下仅显示可以访问的素材。",
                ))
            })
            .child(
                row()
                    .flex_wrap()
                    .justify_between()
                    .gap(px(6.))
                    .child(c.note(count))
                    .child(pager),
            )
            .children(page.items.chunks(columns).enumerate().map(|(line, chunk)| {
                div().flex().gap(px(GUTTER)).children(
                    chunk.iter().enumerate().map(|(column, asset)| {
                        self.tile(line * columns + column, asset, cell_width)
                    }),
                )
            }))
    }

    fn tile(&self, index: usize, asset: &Asset, width: f32) -> Div {
        let c = self.colors;
        let thumbnail = self
            .desk
            .assets
            .thumbnails
            .get(index)
            .and_then(Option::as_ref);
        let name = asset.name.clone();
        let media = self.image_well(
            thumbnail,
            (width * 0.62).clamp(106., 178.),
            ObjectFit::Cover,
            "缩略图不可用",
        );
        let body = self
            .action(("assets-tile", index), AssetAction::Select(index))
            .aria_label(format!(
                "查看图片，{name}，{} × {}",
                asset.width, asset.height
            ))
            .flex_col()
            .items_stretch()
            .w_full()
            .min_w_0()
            .gap(px(7.))
            .p(px(6.))
            .border_1()
            .border_color(rgb(c.panel()))
            .rounded(px(10.))
            .child(media)
            .child(
                div()
                    .mx(px(4.))
                    .truncate()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(name),
            )
            .child(
                c.note(format!(
                    "{} × {}  ·  {}",
                    asset.width,
                    asset.height,
                    format_name(&asset.mime)
                ))
                .mx(px(4.))
                .truncate(),
            );
        let (action, label, lit) = if asset.deleted_at.is_some() {
            (AssetAction::Restore(index), "恢复", true)
        } else if asset.favorite {
            (AssetAction::Favorite(index), "取消收藏", true)
        } else {
            (AssetAction::Favorite(index), "收藏", false)
        };
        let mark = self
            .action(("assets-mark", index), action)
            .aria_label(format!("{label}，{}", asset.name))
            .h(px(28.))
            .px(px(7.))
            .gap(px(4.))
            .text_size(px(12.5))
            .when(lit, |d| d.bg(rgb(c.soft())).text_color(rgb(c.gold())))
            .when(asset.deleted_at.is_some(), |d| {
                d.child(glyph(I::RotateCcw, 13.))
            })
            .when(asset.deleted_at.is_none(), |d| {
                d.child(if lit { "★" } else { "☆" })
            })
            .child(label);
        c.card().w(px(width)).overflow_hidden().child(body).child(
            row()
                .justify_between()
                .gap(px(4.))
                .pl(px(10.))
                .pr(px(6.))
                .pb(px(7.))
                .child(c.note(origin(asset.source)).min_w_0().truncate())
                .child(mark),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_columns_fit_narrow_and_wide_pages_without_horizontal_scrolling() {
        for width in 260..=1000 {
            let (columns, cell) = layout(width as f32);
            assert!((1..=4).contains(&columns));
            assert!(cell >= TILE);
            let total = columns as f32 * cell + (columns - 1) as f32 * GUTTER;
            assert!((total - width as f32).abs() < 0.01);
        }
    }

    #[test]
    fn unavailable_projects_are_not_mistaken_for_empty_results() {
        let mut query = Query {
            view: View::Trash,
            ..Default::default()
        };
        assert_eq!(empty_copy(&query, false).0, "回收站是空的");
        query.search = "月光".into();
        assert_eq!(empty_copy(&query, false).0, "没有匹配的图片");
        assert_eq!(empty_copy(&query, true).0, "部分素材未能读取");
    }
}
