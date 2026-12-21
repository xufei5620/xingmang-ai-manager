//! Review an explicit import without changing the active draft or submitting jobs.
//! Each view is tied to one preview object. A late click cannot approve a
//! different file, even when its name and project counts happen to match.
use super::*;

impl Desk {
    pub(super) fn begin_story_import(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if !self.storyboard.can_import() || self.story_panel.picking() != Some(Picker::Gallery) {
            return;
        }
        self.close_story_sheet(w, cx);
        self.story_action(Action::Import, w, cx);
    }

    pub(in crate::desk) fn show_story_import(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(preview) = self.storyboard.import_preview.as_ref() else {
            return;
        };
        self.story_panel
            .set_sheet(Some(Sheet::Import(preview.token.clone())));
        if self.story_visible() {
            w.focus(&self.focus, cx);
        }
        cx.notify();
    }

    pub(super) fn finish_story_import(
        &mut self,
        confirm: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.story_visible() {
            return;
        }
        let Some(Sheet::Import(token)) = &self.story_panel.sheet else {
            return;
        };
        let Some(preview) = &self.storyboard.import_preview else {
            self.close_story_sheet(w, cx);
            return;
        };
        if !Arc::ptr_eq(token, &preview.token) {
            self.show_story_import(w, cx);
            return;
        }
        let action = if confirm {
            if !preview.can_confirm() {
                return;
            }
            Action::ConfirmImport(token.clone())
        } else {
            Action::CancelImport
        };
        self.close_story_sheet(w, cx);
        self.story_action(action, w, cx);
        if !confirm && self.storyboard.can_switch() {
            self.pick_story(Picker::Gallery, w, cx);
        }
    }

    pub(super) fn story_import(
        &self,
        token: &Arc<()>,
        l: page::Layout,
        p: Palette,
        cx: &Context<Self>,
    ) -> Div {
        let cancel = self.story_button(
            p,
            "story-import-cancel",
            "取消导入",
            |s, w, c| s.finish_story_import(false, w, c),
            cx,
        );
        let Some(preview) = self
            .storyboard
            .import_preview
            .as_ref()
            .filter(|v| Arc::ptr_eq(token, &v.token))
        else {
            return page::card(p)
                .child(p.note("草稿预览已更新，请重新核对。"))
                .child(cancel.child("返回"));
        };
        let mut body = stack()
            .w(px(l.width.min(780.)))
            .h_full()
            .min_h_0()
            .gap(px(if l.short { 8. } else { 12. }))
            .py(px(if l.short { 12. } else { 20. }))
            .child(
                page::line()
                    .child(heading("导入旧草稿"))
                    .when(self.storyboard.offline(), |h| h.child(badge("离线练习", p.accent)))
                    .child(gap())
                    .child(p.note(format!("导入到 {}", preview.account_label))),
            )
            .child(
                page::line()
                    .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(preview.source.clone()))
                    .child(p.note(format!("共 {} 个工程", preview.rows.len()))),
            )
            .child(
                p.note("仅导入工程记录，原工程会保留。不会迁移图片或视频，也不会自动续查、生成或扣费。")
                    .w_full(),
            );
        if preview.detached > 0 {
            body = body.child(
                p.note(format!(
                    "已移除 {} 个外来任务号，不会续查或提交。",
                    preview.detached
                ))
                .w_full()
                .text_color(rgb(p.warn)),
            );
        }
        let mut list = stack()
            .id("story-import-rows")
            .w_full()
            .min_h_0()
            .flex_1()
            .gap(px(7.))
            .track_scroll(&self.story_panel.picker)
            .overflow_y_scroll();
        for (index, item) in preview.rows.iter().enumerate() {
            let tint = if item.conflict { p.warn } else { p.detail };
            list = list.child(
                page::card(p)
                    .p(px(10.))
                    .gap(px(4.))
                    .when(item.conflict, |v| {
                        v.border_color(rgb(p.user_line)).bg(rgb(p.soft))
                    })
                    .child(
                        page::line()
                            .child(p.note(format!("{:02}", index + 1)))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(item.name.clone()),
                            )
                            .child(badge(item.action, tint)),
                    )
                    .child(p.note(item.detail.clone()).w_full()),
            );
        }
        if preview.rows.is_empty() {
            list = list.child(page::card(p).child(p.note("没有可导入的工程。")));
        }
        let mut summary = format!("新增 {} 个", preview.added);
        if preview.copies > 0 {
            summary.push_str(&format!("（含 {} 个冲突副本）", preview.copies));
        }
        for (n, label) in [
            (preview.unchanged, "内容相同"),
            (preview.skipped, "容量不足"),
            (preview.invalid, "无法读取"),
        ] {
            if n > 0 {
                summary.push_str(&format!(" · {label} {n} 个"));
            }
        }
        let mut footer = page::line()
            .child(p.note(summary).flex_1().min_w(px(142.)))
            .child(cancel.child(if preview.can_confirm() {
                "取消"
            } else {
                "返回工程库"
            }));
        if preview.can_confirm() {
            footer = footer.child(
                self.story_button(
                    p.primary(),
                    "story-import-confirm",
                    "确认导入",
                    |s, w, c| s.finish_story_import(true, w, c),
                    cx,
                )
                .child(format!("确认导入 {} 个", preview.added)),
            );
        }
        stack()
            .size_full()
            .min_h_0()
            .items_center()
            .child(body.child(list).child(footer))
    }
}
