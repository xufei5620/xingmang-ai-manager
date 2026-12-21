use super::*;

pub(super) fn has_filters(query: &Query) -> bool {
    !query.search.is_empty()
        || query.source.is_some()
        || query.tag.is_some()
        || query.prompt.is_some()
        || query.run_id.is_some()
        || query.node_id.is_some()
}

// The index may contain thousands of distinct tags. Keep eight shortcuts
// visible, including an exact match from search even when it is infrequent.
// The controller needs the original page index, not the shortcut position.
fn shortcuts(tags: &[(String, usize)], search: &str) -> impl Iterator<Item = usize> {
    let exact = if search.is_empty() {
        None
    } else {
        tags.iter()
            .position(|(tag, _)| tag.eq_ignore_ascii_case(search))
    };
    exact
        .into_iter()
        .chain((0..tags.len()).filter(move |&i| Some(i) != exact))
        .take(8)
}

impl Library<'_, '_> {
    fn chip(
        &self,
        id: impl Into<ElementId>,
        action: AssetAction,
        label: impl Into<String>,
        selected: bool,
    ) -> Stateful<Div> {
        let label = label.into();
        let c = self.colors;
        self.action(id, action)
            .aria_label(if selected {
                format!("{label}，已选择")
            } else {
                label.clone()
            })
            .h(px(29.))
            .max_w(px((self.width - 76.).clamp(140., 250.)))
            .min_w_0()
            .px(px(9.))
            .rounded(px(7.))
            .text_color(rgb(if selected { c.gold() } else { c.detail() }))
            .when(selected, |d| {
                d.bg(rgb(c.soft())).font_weight(FontWeight::SEMIBOLD)
            })
            .child(div().min_w_0().truncate().child(label))
    }

    pub(super) fn filters(&self) -> Div {
        let c = self.colors;
        let state = &self.desk.assets;
        let query = &state.query;
        let views = row().flex_wrap().gap(px(3.)).children(
            [
                ("assets-all", View::All, "全部"),
                ("assets-favorites", View::Favorites, "收藏"),
                ("assets-recent", View::Recent, "最近使用"),
                ("assets-trash", View::Trash, "回收站"),
            ]
            .into_iter()
            .map(|(id, view, label)| {
                self.chip(id, AssetAction::View(view), label, query.view == view)
            }),
        );
        let search = row()
            .gap(px(7.))
            .min_w_0()
            .when(self.width >= 640., |d| d.w(px(330.)))
            .child(
                div().min_w_0().flex_1().child(
                    self.input(&state.search, "搜索名称、提示词、标签或素材编号")
                        .prefix(glyph(I::Search, 15.).text_color(rgb(c.detail())))
                        .cleanable(true),
                ),
            )
            .child(self.button("assets-search", AssetAction::Search, I::Search, "搜索"));
        let header = if self.width >= 640. {
            row().justify_between()
        } else {
            stack()
        };
        let sources = row()
            .gap(px(3.))
            .flex_wrap()
            .child(c.note("来源").mr(px(5.)))
            .children(
                [
                    ("assets-source-all", None),
                    ("assets-source-generated", Some(Source::Generated)),
                    ("assets-source-imported", Some(Source::Imported)),
                    ("assets-source-legacy", Some(Source::Legacy)),
                ]
                .into_iter()
                .map(|(id, source)| {
                    self.chip(
                        id,
                        AssetAction::Source(source),
                        source.map_or("全部", origin),
                        query.source == source,
                    )
                }),
            );
        let sort = row()
            .gap(px(3.))
            .flex_wrap()
            .child(c.note("排序").mr(px(5.)))
            .children(
                [
                    ("assets-default", Sort::Default, "默认"),
                    ("assets-new", Sort::CreatedDesc, "最新创建"),
                    ("assets-old", Sort::CreatedAsc, "最早创建"),
                    ("assets-used", Sort::UsedDesc, "最近使用"),
                    ("assets-name", Sort::NameAsc, "名称"),
                ]
                .into_iter()
                .map(|(id, sort, label)| {
                    self.chip(id, AssetAction::Sort(sort), label, query.sort == sort)
                }),
            );
        let mut filters = c.card().p(px(11.)).gap(px(6.)).child(
            row()
                .justify_between()
                .flex_wrap()
                .gap(px(5.))
                .child(sources)
                .child(sort),
        );
        if let Some(page) = &state.page
            && !page.tags.is_empty()
        {
            filters = filters.child(
                row()
                    .flex_wrap()
                    .gap(px(4.))
                    .child(
                        c.note(if page.tags.len() > 8 {
                            "常用标签"
                        } else {
                            "标签"
                        })
                        .mr(px(5.)),
                    )
                    .children(shortcuts(&page.tags, &query.search).map(|index| {
                        let (name, count) = &page.tags[index];
                        let active = query.tag.as_ref() == Some(name);
                        let action = if active {
                            AssetAction::ClearTag
                        } else {
                            AssetAction::Tag(index)
                        };
                        self.chip(
                            ("assets-tag", index),
                            action,
                            format!("{name}  {count}"),
                            active,
                        )
                    })),
            );
        }
        if has_filters(query) || query.sort != Sort::Default {
            let selected = row()
                .flex_wrap()
                .gap(px(6.))
                .when_some(query.tag.as_ref(), |r, tag| {
                    r.child(self.chip(
                        "assets-clear-tag",
                        AssetAction::ClearTag,
                        format!("标签  {tag}  ×"),
                        true,
                    ))
                })
                .when(!query.search.is_empty(), |r| {
                    r.child(
                        c.note(format!("搜索「{}」", query.search))
                            .max_w(px(200.))
                            .truncate(),
                    )
                })
                .when(query.prompt.is_some(), |r| r.child(c.note("同一提示词")))
                .when(query.run_id.is_some(), |r| r.child(c.note("同一次运行")))
                .when(query.node_id.is_some(), |r| r.child(c.note("同一节点")))
                .child(
                    self.action("assets-clear", AssetAction::Clear)
                        .aria_label("清除筛选与排序")
                        .text_color(rgb(c.gold()))
                        .gap(px(4.))
                        .px(px(7.))
                        .h(px(29.))
                        .child(glyph(I::X, 14.))
                        .child("清除筛选"),
                );
            filters = filters.child(selected);
        }
        stack()
            .gap(px(10.))
            .child(header.gap(px(8.)).child(views).child(search))
            .child(filters)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infrequent_exact_tags_use_their_original_index() {
        let tags = (0..20)
            .map(|i| (format!("样例{i}"), 20 - i))
            .collect::<Vec<_>>();
        assert_eq!(
            shortcuts(&tags, "").collect::<Vec<_>>(),
            (0..8).collect::<Vec<_>>()
        );
        assert_eq!(
            shortcuts(&tags, "样例16").collect::<Vec<_>>(),
            [16, 0, 1, 2, 3, 4, 5, 6]
        );
        assert_eq!(shortcuts(&tags, "样例1").filter(|&i| i == 1).count(), 1);
    }

    #[test]
    fn distinguishes_empty_views_from_filtered_results() {
        for view in [View::All, View::Trash, View::Recent, View::Favorites] {
            let mut query = Query {
                view,
                sort: Sort::CreatedAsc,
                ..Default::default()
            };
            assert!(!has_filters(&query));
            query.node_id = Some("sample-node".into());
            assert!(has_filters(&query));
            query.node_id = None;
            query.source = Some(Source::Generated);
            assert!(has_filters(&query));
        }
    }
}
