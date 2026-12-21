use super::*;

pub(super) fn matching(choices: &[(String, String)], query: &str) -> Vec<usize> {
    let query = query.trim().to_lowercase();
    choices
        .iter()
        .enumerate()
        .filter_map(|(i, (group, model))| {
            (query.is_empty()
                || group.to_lowercase().contains(&query)
                || model.to_lowercase().contains(&query))
            .then_some(i)
        })
        .collect()
}

impl Desk {
    pub(super) fn show_movie_models(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.movie_ready() {
            return;
        }
        self.save_movie_draft(w, cx);
        let panel = &mut self.movie_panel;
        panel.set_sheet(Some(Sheet::Models));
        panel.cursor = 0;
        panel.search.update(cx, |field, c| {
            field.set_value("", w, c);
            field.focus(w, c);
        });
        cx.notify();
    }

    fn movie_matches(&self, cx: &App) -> Vec<usize> {
        matching(
            &self.movie.choices,
            self.movie_panel.search.read(cx).value().as_str(),
        )
    }

    pub(super) fn move_movie_cursor(&mut self, down: bool, cx: &App) {
        let count = self.movie_matches(cx).len();
        if count == 0 || self.movie.models_busy() {
            return;
        }
        let panel = &mut self.movie_panel;
        let current = panel.cursor.min(count - 1);
        panel.cursor = if down {
            (current + 1) % count
        } else {
            current.checked_sub(1).unwrap_or(count - 1)
        };
        panel.list.scroll_to_item(panel.cursor);
    }

    pub(super) fn choose_movie_cursor(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(&i) = self.movie_matches(cx).get(self.movie_panel.cursor) {
            self.choose_movie_model(i, w, cx);
        }
    }

    fn choose_movie_model(&mut self, i: usize, w: &mut Window, cx: &mut Context<Self>) {
        if self.movie.busy() || self.movie.models_busy() || !self.movie_matches(cx).contains(&i) {
            return;
        }
        if let Some((group, model)) = self.movie.choices.get(i).cloned() {
            self.movie_action(Action::SetModel(group, model), w, cx);
            self.close_movie_sheet(w, cx);
        }
    }

    pub(super) fn movie_models(&self, width: f32, p: Palette, cx: &Context<Self>) -> Div {
        let session = &self.movie;
        let width = width.min(560.);
        let mut filter = row().w(px(width)).gap(px(8.)).flex_shrink_0().child(
            div()
                .flex_1()
                .min_w_0()
                .child(p.input(&self.movie_panel.search, "搜索视频模型或分组")),
        );
        if !session.offline() && !session.models_busy() && !session.busy() {
            filter = filter.child(
                self.movie_button(
                    p,
                    "movie-refresh",
                    "刷新模型列表",
                    |s, w, c| {
                        s.movie_panel.cursor = 0;
                        s.movie_panel.list.set_offset(Point::default());
                        s.movie_action(Action::RefreshModels, w, c);
                    },
                    cx,
                )
                .child(glyph(I::RefreshCw, 14.))
                .child("刷新"),
            );
        }
        let mut rows = stack()
            .id("movie-model-rows")
            .w(px(width))
            .min_h_0()
            .flex_1()
            .gap(px(6.))
            .pb(px(18.))
            .overflow_y_scroll()
            .track_scroll(&self.movie_panel.list);
        let matches = self.movie_matches(cx);
        if session.models_busy() || session.busy() {
            rows = rows.child(p.note(session.status()));
        } else if matches.is_empty() {
            let text = if session.choices.is_empty() {
                session
                    .notice
                    .clone()
                    .unwrap_or_else(|| "当前没有可用的视频模型，请刷新后重试。".into())
            } else {
                "未找到匹配的模型或分组。".into()
            };
            rows = rows.child(p.note(text));
        } else {
            for (position, &i) in matches.iter().enumerate() {
                let (group, model) = &session.choices[i];
                let selected = session.request.group == *group && session.request.model == *model;
                let highlighted = position == self.movie_panel.cursor;
                rows = rows.child(
                    self.movie_button(
                        p,
                        ("movie-model-choice", i),
                        format!("{model}，{group}"),
                        move |s, w, c| s.choose_movie_model(i, w, c),
                        cx,
                    )
                    .aria_selected(selected)
                    .w_full()
                    .h(px(54.))
                    .border_1()
                    .border_color(rgb(if highlighted { p.focus } else { p.line }))
                    .bg(rgb(if selected { p.soft } else { p.panel }))
                    .child(
                        stack()
                            .min_w_0()
                            .flex_1()
                            .child(div().truncate().child(model.clone()))
                            .child(p.note(group.clone()).truncate()),
                    )
                    .when(selected, |b| {
                        b.child(glyph(I::Check, 15.).text_color(rgb(p.accent)))
                    }),
                );
            }
        }
        stack()
            .items_center()
            .min_h_0()
            .w_full()
            .flex_1()
            .gap(px(10.))
            .child(filter)
            .child(p.note("↑ ↓ 选择，Enter 确认，Esc 返回").w(px(width)))
            .child(rows)
    }
}
