//! The gallery and the model/clip pickers share a searchable, keyboard-driven
//! list. A row binds its value at open time, never a freshly sorted array index.
use super::*;
use jiff::{Timestamp, tz::TimeZone};
pub(super) use xingmang_storage::storyboard::MAX_NAME as NAME_LIMIT;
use xingmang_storage::storyboard::MAX_PROJECTS;

#[derive(Clone, PartialEq)]
pub(super) struct Pick {
    label: String,
    meta: String,
    value: String,
    group: String,
    current: bool,
    version: u64,
}

impl Pick {
    fn matches(&self, q: &str) -> bool {
        q.is_empty()
            || self.label.to_lowercase().contains(q)
            || self.meta.to_lowercase().contains(q)
    }
}

impl Picker {
    fn title(self) -> &'static str {
        match self {
            Self::Gallery => "我的视频工程",
            Self::Text => "选择文字模型",
            Self::Video => "选择视频模型",
            Self::Clips(_) => "使用已有片段",
        }
    }
    fn rows(self, s: &Session) -> Vec<Pick> {
        match self {
            Self::Gallery => {
                let tz = TimeZone::try_system().unwrap_or(TimeZone::UTC);
                s.projects
                    .iter()
                    .map(|item| {
                        let stamp = i64::try_from(item.updated_at)
                            .ok()
                            .and_then(|ms| Timestamp::from_millisecond(ms).ok())
                            .map(|ts| {
                                ts.to_zoned(tz.clone())
                                    .strftime("%Y/%m/%d %H:%M")
                                    .to_string()
                            })
                            .unwrap_or_default();
                        Pick {
                            label: item.display_name(),
                            meta: format!(
                                "{} · {} · {}",
                                item.project.draft_progress(),
                                item.project.settings.aspect,
                                stamp
                            ),
                            value: item.id.clone(),
                            group: String::new(),
                            current: s.item.as_ref().is_some_and(|i| i.id == item.id),
                            version: item.updated_at,
                        }
                    })
                    .collect()
            }
            Self::Text | Self::Video => {
                let video = self == Self::Video;
                let choices = if video {
                    &s.video_choices
                } else {
                    &s.text_choices
                };
                choices
                    .iter()
                    .map(|(group, model)| Pick {
                        label: model.clone(),
                        meta: if group.is_empty() {
                            "默认分组".into()
                        } else {
                            format!("分组 · {group}")
                        },
                        value: model.clone(),
                        group: group.clone(),
                        version: 0,
                        current: s.project().is_some_and(|p| {
                            let spec = &p.settings;
                            if video {
                                spec.video_model == *model && spec.video_group == *group
                            } else {
                                spec.text_model == *model && spec.text_group == *group
                            }
                        }),
                    })
                    .collect()
            }
            Self::Clips(index) => s
                .clips
                .iter()
                .enumerate()
                .map(|(i, clip)| {
                    let length = clip
                        .duration_ms
                        .map(|ms| format!("{:.1} 秒", ms as f64 / 1000.))
                        .unwrap_or_else(|| "时长未知".into());
                    let dims = clip
                        .width
                        .zip(clip.height)
                        .map(|(w, h)| format!("{w} × {h}"))
                        .unwrap_or_else(|| "尺寸未知".into());
                    Pick {
                        label: format!("片段 {:02} · {length}", i + 1),
                        meta: format!("{dims} · {:.2} MB", clip.bytes as f64 / 1048576.),
                        value: clip.id.clone(),
                        group: String::new(),
                        version: 0,
                        current: s
                            .project()
                            .and_then(|p| p.shots.get(index))
                            .and_then(|sh| sh.clip.as_ref())
                            .is_some_and(|v| v.asset_id == clip.id),
                    }
                })
                .collect(),
        }
    }
}

impl Desk {
    pub(super) fn pick_story(&mut self, kind: Picker, w: &mut Window, cx: &mut Context<Self>) {
        let allowed = if kind == Picker::Gallery {
            self.story_visible() && self.story_panel.sheet.is_none() && self.storyboard.can_switch()
        } else {
            self.story_ready()
        };
        if !allowed {
            return;
        }
        self.story_panel.set_sheet(Some(Sheet::Pick(kind)));
        self.story_panel.rows = kind.rows(&self.storyboard);
        self.story_panel.search.update(cx, |f, c| {
            f.set_value("", w, c);
            f.focus(w, c)
        });
        cx.notify();
    }

    fn filtered_story_rows(&self, cx: &App) -> Vec<usize> {
        let q = self
            .story_panel
            .search
            .read(cx)
            .value()
            .trim()
            .to_lowercase();
        self.story_panel
            .rows
            .iter()
            .enumerate()
            .filter_map(|(i, row)| row.matches(&q).then_some(i))
            .collect()
    }

    pub(super) fn move_story_cursor(&mut self, down: bool, cx: &Context<Self>) {
        let len = self.filtered_story_rows(cx).len();
        if len == 0 {
            return;
        }
        let panel = &mut self.story_panel;
        panel.cursor = if down {
            (panel.cursor + 1) % len
        } else {
            (panel.cursor + len - 1) % len
        };
        panel.picker.scroll_to_item(panel.cursor);
        panel.bump();
    }

    pub(super) fn choose_story_cursor(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(&index) = self.filtered_story_rows(cx).get(self.story_panel.cursor) {
            self.choose_story_row(index, false, w, cx);
        }
    }

    fn choose_story_row(
        &mut self,
        index: usize,
        delete: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(kind) = self.story_panel.picking() else {
            return;
        };
        let Some(row) = self.story_panel.rows.get(index) else {
            return;
        };
        let blocked = if kind == Picker::Gallery {
            !self.storyboard.can_switch()
        } else {
            self.storyboard.busy()
        };
        if blocked || self.story_panel.composing(cx) {
            return;
        }
        let action = match kind {
            Picker::Gallery => {
                let Some(pos) = self.storyboard.projects.iter().position(|item| {
                    item.id == row.value && (!delete || item.updated_at == row.version)
                }) else {
                    self.close_story_sheet(w, cx);
                    self.story_panel.message = Some("工程列表已更新，请重新选择。".into());
                    return;
                };
                if delete {
                    self.review_story(review::Request::Delete(pos), w, cx);
                    return;
                }
                Action::Open(row.value.clone())
            }
            Picker::Text => Action::TextModel(row.group.clone(), row.value.clone()),
            Picker::Video => Action::VideoModel(row.group.clone(), row.value.clone()),
            Picker::Clips(i) if self.storyboard.selected == Some(i) => {
                // Choosing the already attached clip must not erase its cuts.
                if row.current {
                    self.close_story_sheet(w, cx);
                    return;
                }
                Action::UseClip(i, row.value.clone())
            }
            Picker::Clips(_) => return,
        };
        self.close_story_sheet(w, cx);
        self.story_action(action, w, cx);
    }

    pub(super) fn story_picker(
        &self,
        kind: Picker,
        l: page::Layout,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let panel = &self.story_panel;
        let gallery = kind == Picker::Gallery;
        let count = panel.rows.len();
        let changed = gallery
            && (count != self.storyboard.projects.len()
                || panel
                    .rows
                    .iter()
                    .zip(&self.storyboard.projects)
                    .any(|(row, item)| row.value != item.id || row.version != item.updated_at));
        let occupied = self.storyboard.projects.len()
            + usize::from(self.storyboard.saved.is_none() && self.storyboard.dirty());
        let narrow = l.width < 500.;
        let compact = l.width < 600.;
        let mut header = page::line()
            .child(
                self.story_button(
                    p,
                    "story-picker-close",
                    "返回分镜",
                    Self::close_story_sheet,
                    cx,
                )
                .child(glyph(I::ArrowLeft, 15.))
                .when(!narrow, |b| b.child("返回分镜")),
            )
            .child(heading(kind.title()))
            .child(gap());
        if gallery {
            if self.storyboard.background_count() > 0 && !compact {
                header = header.child(badge(
                    format!("后台 {} 个", self.storyboard.background_count()),
                    p.accent,
                ));
            }
            if !compact {
                header = header.child(badge(format!("{count} / {MAX_PROJECTS}"), p.muted))
            }
            let label = if self.storyboard.offline() {
                "练习导入"
            } else {
                "导入旧草稿"
            };
            header = if self.storyboard.can_import() {
                header.child(
                    self.story_button(p, "story-import", label, Self::begin_story_import, cx)
                        .when(!compact, |b| b.child(glyph(I::FolderOpen, 15.)))
                        .child(label),
                )
            } else {
                header.child(page::disabled(p, label))
            };
            header = if !self.storyboard.can_switch() {
                header.child(page::disabled(p, "新建工程"))
            } else if occupied < MAX_PROJECTS {
                header.child(
                    self.story_button(
                        p.primary(),
                        "story-new",
                        "新建工程",
                        |s, w, c| {
                            s.close_story_sheet(w, c);
                            s.story_action(Action::New, w, c);
                        },
                        cx,
                    )
                    .child(glyph(I::Plus, 14.))
                    .child("新建工程"),
                )
            } else {
                header.child(page::disabled(p, "工程已满"))
            };
        }
        let filtered = self.filtered_story_rows(cx);
        let mut list = stack()
            .id("story-picker-rows")
            .w_full()
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(&panel.picker)
            .gap(px(7.));
        if filtered.is_empty() {
            let msg = if count > 0 {
                "没有匹配的结果，试试其他关键词。"
            } else if gallery {
                "还没有保存的工程。先写下想法，或添加一个镜头。"
            } else if matches!(kind, Picker::Clips(_)) {
                "作品库里还没有可用的视频片段。"
            } else {
                "暂无可用模型，请返回分镜刷新。"
            };
            list = list.child(page::card(p).child(p.note(msg)));
        }
        for (cursor, index) in filtered.into_iter().enumerate() {
            let item = &panel.rows[index];
            let active = cursor == panel.cursor;
            let running = gallery && self.storyboard.running(&item.value);
            let unsaved = gallery && self.storyboard.needs_save(&item.value);
            let text = stack()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(
                    div()
                        .w_full()
                        .truncate()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(item.label.clone()),
                )
                .child(p.note(item.meta.clone()).w_full().truncate());
            let button = self
                .story_button(
                    p,
                    ("story-pick", index),
                    item.label.clone(),
                    move |s, w, c| s.choose_story_row(index, false, w, c),
                    cx,
                )
                .flex_1()
                .min_w_0()
                .h(px(64.))
                .justify_start()
                .aria_selected(active)
                .child(text)
                .when(item.current, |b| {
                    b.child(glyph(I::Check, 15.).text_color(rgb(p.accent)))
                });
            let mut item_row = row()
                .w_full()
                .min_w_0()
                .flex_shrink_0()
                .gap(px(4.))
                .px(px(6.))
                .rounded(px(10.))
                .border_1()
                .border_color(rgb(if active { p.user_line } else { p.line }))
                .bg(rgb(if active { p.soft } else { p.panel }))
                .child(button);
            if unsaved {
                item_row = item_row.child(badge("保存失败", p.bad));
            } else if running {
                let label = if self.storyboard.checking(&item.value) {
                    "续查中"
                } else {
                    "生成中"
                };
                item_row = item_row.child(badge(label, p.accent));
            } else if gallery && !self.storyboard.can_switch() {
                item_row = item_row.child(page::disabled(p, "请稍候"));
            } else if gallery {
                item_row = item_row.child(
                    self.story_button(
                        p,
                        ("story-delete", index),
                        format!("删除工程 {}", item.label),
                        move |s, w, c| s.choose_story_row(index, true, w, c),
                        cx,
                    )
                    .text_color(rgb(p.bad))
                    .child(glyph(I::Trash, 14.))
                    .when(!narrow, |b| b.child("删除")),
                );
            }
            list = list.child(item_row);
        }
        let body = stack()
            .h_full()
            .w(px(l.width.min(780.)))
            .min_h_0()
            .gap(px(12.))
            .py(px(14.))
            .child(header)
            .child(p.input(&panel.search, "搜索列表").cleanable(true))
            .when(gallery && !self.storyboard.can_import(), |b| {
                b.child(p.note("所有工程保存完成、后台任务结束后即可导入。"))
            })
            .when(changed, |b| {
                b.child(
                    page::line().child(p.note("工程已更新。")).child(
                        self.story_button(
                            p,
                            "story-update-list",
                            "刷新列表",
                            |s, _, _| {
                                s.story_panel.rows = Picker::Gallery.rows(&s.storyboard);
                                s.story_panel.cursor = 0;
                                s.story_panel.picker.set_offset(Point::default());
                            },
                            cx,
                        )
                        .child(glyph(I::RefreshCw, 13.))
                        .child("刷新列表"),
                    ),
                )
            })
            .when(gallery && occupied >= MAX_PROJECTS, |b| {
                b.child(
                    p.note("请先删除不再需要的工程，再新建。")
                        .text_color(rgb(p.warn)),
                )
            })
            .child(list);
        stack().size_full().items_center().min_h_0().child(body)
    }
}
