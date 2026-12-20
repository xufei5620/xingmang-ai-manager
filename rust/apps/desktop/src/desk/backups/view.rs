use super::*;
use crate::desk::settings::{Colors, label};
use jiff::{Timestamp, tz::TimeZone};

fn when_saved(value: Option<u64>) -> String {
    let Some(time) = value
        .and_then(|n| i64::try_from(n / 1000).ok())
        .and_then(|n| Timestamp::from_second(n).ok())
    else {
        return "时间未知".into();
    };
    let Ok(zone) = TimeZone::try_system() else {
        return time.to_string();
    };
    let z = time.to_zoned(zone);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        z.year(),
        z.month(),
        z.day(),
        z.hour(),
        z.minute(),
        z.second()
    )
}

fn size(n: Option<usize>) -> String {
    match n {
        None => "不存在".into(),
        Some(n) if n < 1024 => format!("{n} B"),
        Some(n) if n < 1024 * 1024 => format!("{:.1} KiB", n as f64 / 1024.),
        Some(n) => format!("{:.1} MiB", n as f64 / (1024. * 1024.)),
    }
}

fn reason(entry: &BackupSummary) -> &'static str {
    match entry.reason {
        BackupReason::Previous => "上一版",
        BackupReason::Manual => "手动备份",
    }
}

fn file_name(file: BackupFile) -> &'static str {
    match file {
        BackupFile::Main => "主配置",
        BackupFile::Auth => "登录配置",
        BackupFile::OriginalMain => "接入前的主配置",
        BackupFile::OriginalAuth => "接入前的登录配置",
        BackupFile::SourceMarker => "来源记录",
    }
}

fn operation(action: BackupAction) -> &'static str {
    match action {
        BackupAction::Keep => "保持不变",
        BackupAction::Create => "新建",
        BackupAction::Replace => "替换",
        BackupAction::Remove => "移除",
    }
}

fn button(
    colors: Colors,
    id: impl Into<ElementId>,
    icon: I,
    title: &'static str,
    action: Action,
    cx: &Context<Desk>,
) -> Stateful<Div> {
    colors
        .interactive(interactive(
            id,
            move |s, w, c| s.backup_action(action, w, c),
            cx,
        ))
        .aria_label(title)
        .h(px(32.))
        .px(px(11.))
        .gap(px(6.))
        .justify_center()
        .border_1()
        .border_color(rgb(colors.pick(0xd6dae1, 0x41454d)))
        .bg(rgb(colors.panel()))
        .when(matches!(action, Action::Confirm), |d| {
            d.bg(rgb(colors.soft()))
                .text_color(rgb(colors.gold()))
                .border_color(rgb(colors.gold()))
                .font_weight(FontWeight::SEMIBOLD)
        })
        .child(glyph(icon, 14.))
        .child(title)
}

fn warn(colors: Colors) -> u32 {
    colors.pick(0xab3324, 0xffaaa0)
}

fn restore_details(colors: Colors, preview: &BackupPreview) -> Div {
    let summary = &preview.summary;
    let removed = preview
        .changes
        .iter()
        .any(|item| item.action == BackupAction::Remove);
    stack()
        .gap(px(7.))
        .child(colors.note(format!(
            "{}   ·   {}   ·   {}",
            reason(summary),
            when_saved(summary.created_at_ms),
            size(Some(summary.total_size))
        )))
        .children(preview.changes.iter().map(|item| {
            row()
                .flex_wrap()
                .gap(px(7.))
                .child(
                    colors
                        .note(file_name(item.file))
                        .text_color(rgb(colors.text())),
                )
                .child(gap())
                .child(colors.note(format!(
                    "{} → {}",
                    size(item.current_size),
                    size(item.backup_size)
                )))
                .child(colors.note(operation(item.action)).text_color(rgb(
                    if item.action == BackupAction::Remove {
                        warn(colors)
                    } else {
                        colors.gold()
                    },
                )))
        }))
        .when(removed, |d| {
            d.child(
                colors
                    .note("标为「移除」的文件在备份时不存在。恢复会移除当前预览区中的对应文件。")
                    .text_color(rgb(warn(colors))),
            )
        })
}

fn confirmation(colors: Colors, review: &Review, tool: Tool, cx: &Context<Desk>) -> Div {
    let (title, detail, submit) = match review {
        Review::Create => (
            "创建手动备份",
            "将在预览区另存当前配置，包括已保存的来源记录。文件可能含有明文密钥。不会覆盖已有手动备份。",
            Some(("确认备份", I::FilePlus)),
        ),
        Review::Restore(_) => (
            "确认恢复配置",
            "先将现状保存为新的「上一版」，再恢复所选配置。备份中的密钥来源未核实，可能与当前账号不同。",
            Some(("确认恢复", I::RotateCcw)),
        ),
        Review::Inspect(preview) => (
            "备份详情",
            preview
                .summary
                .restore_blocked
                .unwrap_or("当前无法恢复这份备份。"),
            None,
        ),
    };
    let mut view = stack()
        .gap(px(11.))
        .child(label(format!("{} · {title}", tool.title())));
    if let Review::Restore(plan) = review {
        view = view.child(restore_details(colors, plan.preview()));
    } else if let Review::Inspect(preview) = review {
        view = view.child(restore_details(colors, preview));
    }
    view.child(colors.note(detail)).child(
        row()
            .flex_wrap()
            .gap(px(9.))
            .child(button(
                colors,
                "backup-dismiss",
                I::ArrowLeft,
                "返回列表",
                Action::Dismiss,
                cx,
            ))
            .when_some(submit, |d, (name, icon)| {
                d.child(button(
                    colors,
                    "backup-confirm",
                    icon,
                    name,
                    Action::Confirm,
                    cx,
                ))
            }),
    )
}

fn entry_row(colors: Colors, index: usize, item: BackupSummary, cx: &Context<Desk>) -> Div {
    let title = format!("{}   ·   {}", reason(&item), when_saved(item.created_at_ms));
    let info = if item.valid {
        format!(
            "{} / {} 个文件   ·   {}",
            item.existing_file_count,
            item.file_count,
            size(Some(item.total_size))
        )
    } else {
        "校验未通过".to_owned()
    };
    let mut details = stack()
        .flex_1()
        .min_w_0()
        .gap(px(3.))
        .child(
            div()
                .text_size(px(13.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(title),
        )
        .child(colors.note(info).text_color(rgb(if item.valid {
            colors.detail()
        } else {
            warn(colors)
        })));
    if let Some(reason) = item.error.or(item.restore_blocked) {
        details = details.child(colors.note(reason).text_color(rgb(if item.valid {
            colors.detail()
        } else {
            warn(colors)
        })));
    }
    row().gap(px(9.)).child(details).when(item.valid, |d| {
        d.child(button(
            colors,
            ("backup-preview", index),
            I::ChevronRight,
            if item.can_restore {
                "预览恢复"
            } else {
                "查看详情"
            },
            Action::Preview(item.id),
            cx,
        ))
    })
}

impl Panel {
    fn list(&self, colors: Colors, cx: &Context<Desk>) -> Div {
        let Some(rows) = &self.rows else {
            return colors.note("点击「读取备份」查看所选工具在预览区的备份。");
        };
        if rows.is_empty() {
            return colors.note("该工具还没有备份。保存配置会保留上一版，也可以单独创建手动备份。");
        }
        let count = rows.len().div_ceil(PAGE_SIZE);
        let page = self.page.min(count - 1);
        let mut list = stack().gap(px(10.));
        for (index, &entry) in rows
            .iter()
            .enumerate()
            .skip(page * PAGE_SIZE)
            .take(PAGE_SIZE)
        {
            list = list
                .child(rule().bg(rgb(colors.line())))
                .child(entry_row(colors, index, entry, cx));
        }
        if count > 1 {
            list = list.child(
                row()
                    .gap(px(8.))
                    .flex_wrap()
                    .child(colors.note(format!("第 {} / {count} 页", page + 1)))
                    .child(gap())
                    .when(page > 0, |d| {
                        d.child(button(
                            colors,
                            "backup-previous",
                            I::ChevronLeft,
                            "上一页",
                            Action::Page(page - 1),
                            cx,
                        ))
                    })
                    .when(page + 1 < count, |d| {
                        d.child(button(
                            colors,
                            "backup-next",
                            I::ChevronRight,
                            "下一页",
                            Action::Page(page + 1),
                            cx,
                        ))
                    }),
            );
        }
        list
    }
}

impl Desk {
    pub(in crate::desk) fn backup_panel(&self, width: f32, cx: &Context<Self>) -> Div {
        let colors = Colors(self.light);
        let panel = &self.backups;
        let mut card = colors
            .card()
            .gap(px(12.))
            .px(px(if width < 420. { 13. } else { 18. }))
            .py(px(15.))
            .child(label("工具配置备份"))
            .child(colors.note("仅管理预览区里的配置。不会读取或改动电脑上其他工具目录。"));
        let Some((_, generation, _)) = self.account.installation() else {
            return card.child(
                row()
                    .flex_wrap()
                    .gap(px(9.))
                    .child(colors.note("登录后可查看、创建和恢复备份。"))
                    .child(
                        colors
                            .interactive(go("backup-login", Target::Page(Page::Account), cx))
                            .h(px(32.))
                            .px(px(10.))
                            .text_color(rgb(colors.gold()))
                            .child("前往账号")
                            .child(glyph(I::ArrowRight, 14.)),
                    ),
            );
        };
        if panel
            .owner
            .as_ref()
            .is_some_and(|owner| !owner.current(&self.account.profile_stamp(), generation))
        {
            return card.child(colors.note(STALE)).child(row().child(button(
                colors,
                "backup-refresh",
                I::RefreshCw,
                "重新读取",
                Action::Refresh,
                cx,
            )));
        }
        if let Some((op, cancel)) = &panel.flight {
            let stopping = cancel.load(Ordering::Acquire);
            let note = if stopping {
                "正在取消，请等待操作结束。"
            } else {
                match op {
                    Operation::List => "正在核对备份列表…",
                    Operation::Create => "正在创建并回读备份…",
                    Operation::Preview => "正在检查备份和当前配置…",
                    Operation::Restore => "正在备份现状并恢复配置…",
                }
            };
            return card.child(
                row()
                    .gap(px(9.))
                    .flex_wrap()
                    .child(colors.note(format!("{} · {note}", panel.tool().title())))
                    .when(!stopping, |d| {
                        d.child(button(
                            colors,
                            "backup-stop",
                            I::X,
                            "取消",
                            Action::Dismiss,
                            cx,
                        ))
                    }),
            );
        }
        if self.manager.busy() || self.manager.confirming() {
            return card.child(colors.note(BUSY));
        }
        if let Some((message, error)) = panel.notice {
            card = card.child(colors.note(message).text_color(rgb(if error {
                warn(colors)
            } else {
                colors.pick(0x196b53, MINT)
            })));
        }
        if let Some(review) = &panel.review {
            return card.child(confirmation(colors, review, panel.tool(), cx));
        }
        let tabs = row().gap(px(6.)).flex_wrap().children(
            xingmang_cli_config::TOOLS
                .into_iter()
                .filter(|tool| self.tools.contains(tool))
                .map(|tool| {
                    let active = tool == panel.tool();
                    colors
                        .interactive(interactive(
                            ("backup-tool", tool as usize),
                            move |s, w, c| s.backup_action(Action::Select(tool), w, c),
                            cx,
                        ))
                        .h(px(32.))
                        .px(px(10.))
                        .aria_label(format!("查看 {} 备份", tool.title()))
                        .when(active, |d| {
                            d.bg(rgb(colors.soft()))
                                .text_color(rgb(colors.gold()))
                                .font_weight(FontWeight::SEMIBOLD)
                        })
                        .child(tool.title())
                }),
        );
        let actions = row()
            .flex_wrap()
            .gap(px(8.))
            .child(button(
                colors,
                "backup-refresh",
                I::RefreshCw,
                if panel.rows.is_some() {
                    "刷新列表"
                } else {
                    "读取备份"
                },
                Action::Refresh,
                cx,
            ))
            .child(button(
                colors,
                "backup-new",
                I::FilePlus,
                "手动备份",
                Action::Create,
                cx,
            ));
        card.child(tabs)
            .child(actions)
            .child(panel.list(colors, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_distinguish_absence_empty_contents_and_removal() {
        assert_ne!(size(None), size(Some(0)));
        assert_ne!(
            operation(BackupAction::Keep),
            operation(BackupAction::Remove)
        );
        assert_eq!(when_saved(None), "时间未知");
        assert_eq!(when_saved(Some(u64::MAX)), "时间未知");
    }
}
