use super::*;
use jiff::{Timestamp, tz::TimeZone};

fn when(ms: u64) -> String {
    let Some(stamp) = i64::try_from(ms)
        .ok()
        .filter(|&t| t > 0)
        .and_then(|t| Timestamp::from_millisecond(t).ok())
    else {
        return "时间未知".into();
    };
    let (zone, suffix) = TimeZone::try_system().map_or((TimeZone::UTC, " UTC"), |zone| (zone, ""));
    let date = stamp.to_zoned(zone);
    format!(
        "{:04}/{:02}/{:02}  {:02}:{:02}{suffix}",
        date.year(),
        date.month(),
        date.day(),
        date.hour(),
        date.minute()
    )
}

fn file_size(bytes: usize) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{:.1} KiB", bytes as f64 / 1024.),
        _ => format!("{:.1} MiB", bytes as f64 / 1_048_576.),
    }
}

impl Library<'_, '_> {
    pub(super) fn detail(&self, index: usize, asset: &Asset) -> Div {
        let wide = self.width >= 748.;
        let image_width = if wide { self.width - 344. } else { self.width };
        let layout = if wide {
            div().flex().items_start()
        } else {
            stack()
        };
        let mut tools = stack()
            .min_w_0()
            .gap(px(12.))
            .when(wide, |v| v.flex_1())
            .when(!wide, |v| v.w_full())
            .child(self.summary(asset));
        if asset.deleted_at.is_none() {
            tools = tools
                .child(self.editors())
                .child(self.project_buttons(asset));
        }
        layout
            .w_full()
            .min_w_0()
            .gap(px(14.))
            .child(
                stack()
                    .w(px(image_width))
                    .gap(px(12.))
                    .min_w_0()
                    .child(self.picture(index, asset, image_width))
                    .child(self.reference_info())
                    .when(
                        asset.prompt.is_some() || asset.run_id.is_some() || asset.node_id.is_some(),
                        |d| d.child(self.related(asset)),
                    ),
            )
            .child(tools)
    }

    fn picture(&self, index: usize, asset: &Asset, width: f32) -> Div {
        let c = self.colors;
        let state = &self.desk.assets;
        let count = state.page.as_ref().map_or(0, |p| p.items.len());
        let image = self.image_well(
            state.preview.as_ref(),
            (width * 0.65).clamp(175., 425.),
            ObjectFit::Contain,
            "图片暂时无法预览",
        );
        let nav = row()
            .gap(px(6.))
            .when(index > 0, |r| {
                r.child(
                    self.action("assets-previous-picture", AssetAction::Select(index - 1))
                        .aria_label("上一张图片")
                        .size(px(30.))
                        .justify_center()
                        .child(glyph(I::ChevronLeft, 16.)),
                )
            })
            .child(c.note(format!("本页 {} / {count}", index + 1)))
            .when(index + 1 < count, |r| {
                r.child(
                    self.action("assets-next-picture", AssetAction::Select(index + 1))
                        .aria_label("下一张图片")
                        .size(px(30.))
                        .justify_center()
                        .child(glyph(I::ChevronRight, 16.)),
                )
            });
        let actions = if asset.deleted_at.is_some() {
            row().child(
                self.button(
                    "assets-restore",
                    AssetAction::Restore(index),
                    I::RotateCcw,
                    "恢复素材",
                )
                .text_color(rgb(c.gold()))
                .bg(rgb(c.soft())),
            )
        } else {
            row()
                .gap(px(7.))
                .flex_wrap()
                .child(
                    self.action("assets-favorite", AssetAction::Favorite(index))
                        .aria_label(if asset.favorite {
                            "取消收藏"
                        } else {
                            "收藏"
                        })
                        .h(px(33.))
                        .px(px(10.))
                        .gap(px(5.))
                        .border_1()
                        .border_color(rgb(c.line()))
                        .when(asset.favorite, |v| {
                            v.bg(rgb(c.soft())).text_color(rgb(c.gold()))
                        })
                        .child(if asset.favorite {
                            "★ 取消收藏"
                        } else {
                            "☆ 收藏"
                        }),
                )
                .when(!state.offline() && state.preview.is_some(), |r| {
                    r.child(self.button(
                        "assets-export",
                        AssetAction::Export,
                        I::Download,
                        "另存到电脑",
                    ))
                })
        };
        c.card().p(px(8.)).gap(px(8.)).child(image).child(
            row()
                .flex_wrap()
                .justify_between()
                .gap(px(8.))
                .child(nav)
                .child(actions),
        )
    }

    fn summary(&self, asset: &Asset) -> Div {
        let c = self.colors;
        let project = asset.project_id.as_ref().map(|id| {
            self.desk
                .assets
                .projects
                .iter()
                .find(|(key, _)| key == id)
                .map_or_else(|| "画布项目".to_owned(), |(_, name)| name.clone())
        });
        c.card()
            .gap(px(6.))
            .p(px(14.))
            .child(
                settings::label(asset.name.clone())
                    .min_w_0()
                    .truncate()
                    .text_size(px(16.)),
            )
            .child(c.note(format!(
                "{}  ·  {} × {}  ·  {}",
                format_name(&asset.mime),
                asset.width,
                asset.height,
                file_size(asset.bytes)
            )))
            .child(c.note(format!(
                "{}  ·  {}",
                origin(asset.source),
                when(asset.created_at)
            )))
            .child(c.note(format!("素材编号  {}", asset.id)).truncate())
            .when_some(project, |v, name| {
                v.child(c.note(format!("所属项目  {name}")).truncate())
            })
            .when_some(asset.last_used_at, |v, ms| {
                v.child(c.note(format!("最近使用  {}", when(ms))))
            })
            .when_some(asset.deleted_at, |v, ms| {
                v.child(c.note(format!("移入回收站  {}", when(ms))))
            })
            .when(asset.after_stop, |v| {
                v.child(self.note(I::Info, "停止后仍生成了图片，已扣费。"))
            })
            .when(!asset.tags.is_empty(), |v| {
                v.child(
                    row()
                        .gap(px(5.))
                        .flex_wrap()
                        .children(asset.tags.iter().map(|tag| {
                            c.note(tag.clone())
                                .max_w(px(196.))
                                .truncate()
                                .px(px(7.))
                                .py(px(2.))
                                .rounded(px(5.))
                                .text_color(rgb(c.gold()))
                                .bg(rgb(c.soft()))
                        })),
                )
            })
    }

    fn editors(&self) -> Div {
        let c = self.colors;
        let state = &self.desk.assets;
        let mut form = c.card().p(px(14.)).gap(px(8.));
        for (title, input, id, action, label, note) in [
            (
                "显示名称",
                &state.name,
                "assets-save-name",
                AssetAction::SaveName,
                "保存名称",
                "只修改素材库里的名称，原文件名不变。",
            ),
            (
                "标签",
                &state.tags,
                "assets-save-tags",
                AssetAction::SaveTags,
                "保存标签",
                "用逗号分隔，最多 12 个，每个不超过 32 个字符。",
            ),
        ] {
            form = form
                .child(settings::label(title))
                .child(
                    row()
                        .gap(px(7.))
                        .min_w_0()
                        .child(div().min_w_0().flex_1().child(self.input(input, title)))
                        .child(self.button(id, action, I::Check, label)),
                )
                .child(c.note(note));
        }
        form
    }

    fn project_buttons(&self, asset: &Asset) -> Div {
        let c = self.colors;
        let mut projects = self
            .desk
            .assets
            .projects
            .iter()
            .enumerate()
            .filter(|(_, (id, _))| asset.project_id.as_ref() != Some(id))
            .peekable();
        let mut section = c
            .card()
            .gap(px(8.))
            .p(px(14.))
            .child(settings::label("复制到画布项目"));
        if projects.peek().is_none() {
            return section.child(c.note("暂无其他可选项目。"));
        }
        section = section.child(c.note("选择项目后，图片副本会加入该项目的素材库。"));
        section.child(
            stack()
                .id("assets-projects")
                .gap(px(5.))
                .max_h(px(158.))
                .overflow_y_scroll()
                .children(projects.map(|(i, (_, name))| {
                    self.action(("assets-project", i), AssetAction::CopyToProject(i))
                        .aria_label(format!("复制到项目，{name}"))
                        .h(px(33.))
                        .min_w_0()
                        .w_full()
                        .gap(px(7.))
                        .px(px(8.))
                        .border_1()
                        .border_color(rgb(c.line()))
                        .child(glyph(I::Layers, 15.).text_color(rgb(c.gold())))
                        .child(div().min_w_0().flex_1().truncate().child(name.clone()))
                        .child(glyph(I::Copy, 14.))
                })),
        )
    }

    fn reference_info(&self) -> Div {
        let c = self.colors;
        let state = &self.desk.assets;
        let linked = state
            .usage
            .as_ref()
            .is_some_and(|usage| usage.saved_projects > 0 || usage.archived_projects > 0);
        let unknown = !state.usage_loading && state.usage.is_none();
        let tone = if unknown {
            c.pick(0xb42318, 0xff9b93)
        } else if linked {
            c.pick(0x9a4a0c, 0xf6b47c)
        } else {
            c.gold()
        };
        let text = match &state.usage {
            Some(usage) => format!(
                "已保存项目 {} 个  ·  已归档项目 {} 个",
                usage.saved_projects, usage.archived_projects
            ),
            None if state.usage_loading => "正在核对已保存的项目…".into(),
            None => "尚未取得项目引用信息，请稍后重试。".into(),
        };
        c.card()
            .gap(px(6.))
            .p(px(14.))
            .when(linked || unknown, |d| d.border_color(rgb(tone)))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(6.))
                    .child(
                        glyph(if unknown { I::TriangleAlert } else { I::Link }, 15.)
                            .text_color(rgb(tone)),
                    )
                    .child(settings::label(if linked {
                        "已有项目引用"
                    } else {
                        "项目引用"
                    }))
                    .child(gap())
                    .when(!state.usage_loading, |r| {
                        r.child(
                            self.button(
                                "assets-recheck",
                                AssetAction::Refresh,
                                I::RefreshCw,
                                "重新检查",
                            )
                            .aria_label("重新检查项目引用")
                            .h(px(29.)),
                        )
                    }),
            )
            .child(text)
            .child(c.note("未核对当前画布、聊天和运行候选，暂不支持删除素材。"))
    }

    fn related(&self, asset: &Asset) -> Div {
        let c = self.colors;
        let filters = row()
            .gap(px(7.))
            .flex_wrap()
            .when(asset.prompt.is_some(), |r| {
                r.child(self.button(
                    "assets-same-prompt",
                    AssetAction::SamePrompt,
                    I::Search,
                    "同一提示词",
                ))
            })
            .when(asset.run_id.is_some(), |r| {
                r.child(self.button(
                    "assets-same-run",
                    AssetAction::SameRun,
                    I::Search,
                    "同一次运行",
                ))
            })
            .when(asset.node_id.is_some(), |r| {
                r.child(self.button(
                    "assets-same-node",
                    AssetAction::SameNode,
                    I::Search,
                    "同一节点",
                ))
            });
        c.card()
            .p(px(14.))
            .gap(px(8.))
            .child(settings::label("查找相关素材"))
            .when_some(asset.prompt.as_ref(), |v, prompt| {
                v.child(
                    c.note(prompt.clone())
                        .id("assets-prompt")
                        .p(px(8.))
                        .rounded(px(7.))
                        .bg(rgb(c.pick(0xf3f0e9, 0x1c1f28)))
                        .text_color(rgb(c.text()))
                        .max_h(px(140.))
                        .overflow_y_scroll(),
                )
            })
            .child(filters)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_does_not_show_invalid_times_or_round_small_files_to_zero() {
        assert_eq!(when(u64::MAX), "时间未知");
        assert_eq!(file_size(38), "38 B");
        assert_eq!(file_size(1024), "1.0 KiB");
        assert_eq!(file_size(1_048_576), "1.0 MiB");
    }
}
