use super::theme::{ButtonKind, LayoutSize, StepState, Tone, ToolsTheme};
use super::*;
use std::cmp::Ordering;
use xingmang_desktop_install::preview::Info;

const MIB: f64 = 1024.0 * 1024.0;
const STEPS: [&str; 4] = ["检查版本", "下载", "核验", "清理"];

pub(super) fn confirm(
    review: &desktop_source::Review,
    info: Option<&Info>,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let compact = LayoutSize::from_width(width).is_compact();
    let tool = review.tool;
    let title = tool.title();
    let detail = if cfg!(target_os = "macos") {
        "将完整安装包下载到临时目录，解压后核对发布者与版本，完成后清理临时文件。"
    } else {
        "将完整安装包下载到临时目录，核对发布者与版本后清理文件。"
    };
    let size_row = info
        .and_then(|item| item.bytes)
        .filter(|&bytes| bytes > 0)
        .map(|bytes| {
            let size = format_mib(bytes);
            theme.badge(format!("官网查询大小 {size}"), Tone::Neutral)
        });

    let header = row()
        .w_full()
        .min_w_0()
        .items_center()
        .gap(px(10.0))
        .child(theme.tool_logo(tool, if compact { 32.0 } else { 38.0 }))
        .child(
            stack()
                .flex_1()
                .min_w_0()
                .gap(px(3.0))
                .child(theme.heading(format!("验证 {title} 安装包")))
                .child(theme.detail_text(detail)),
        );

    let notes = theme
        .subcard()
        .gap(px(6.0))
        .child(theme.detail_text(review.selection.detail()))
        .child(theme.detail_text(
            "核验后不会启动或安装。首次安装需要单独确认，届时会从核验通过的来源重新下载。",
        ))
        .child(theme.note("安装包可能有几百 MB，请留意网络流量和剩余磁盘空间。"));

    let actions = ToolsTheme::wrap_row(9.0)
        .child(theme.control(
            "tool-confirm",
            Desk::approve_tool,
            Some(I::Check),
            "下载并验证",
            ButtonKind::Primary,
            cx,
        ))
        .child(theme.control(
            "tool-dismiss",
            Desk::dismiss_tool,
            Some(I::X),
            "取消",
            ButtonKind::Secondary,
            cx,
        ));

    theme
        .card_for(width)
        .child(header)
        .child(
            ToolsTheme::wrap_row(6.0)
                .child(theme.badge("仅下载核验", Tone::Info))
                .child(theme.badge(review.selection.label(), Tone::Accent))
                .children(size_row),
        )
        .child(notes)
        .child(theme.divider())
        .child(actions)
}

pub(super) fn progress(
    tool: Tool,
    stage: official::Stage,
    job: &Active,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let compact = LayoutSize::from_width(width).is_compact();
    let cancelled = job.cancel.load(std::sync::atomic::Ordering::Acquire);
    let idx = step_index(&stage);
    let states = step_states(idx, cancelled);
    let (badge_text, badge_tone) = status_badge(&stage, cancelled);
    let (stage_label, note, note_tone) = stage_copy(&stage, cancelled);

    let header = row()
        .w_full()
        .min_w_0()
        .items_center()
        .gap(px(10.0))
        .child(theme.tool_logo(tool, if compact { 30.0 } else { 36.0 }))
        .child(
            stack()
                .flex_1()
                .min_w_0()
                .gap(px(4.0))
                .child(
                    ToolsTheme::wrap_row(8.0)
                        .child(theme.heading(tool.title()))
                        .child(theme.badge(job.desktop_source, Tone::Neutral))
                        .child(theme.badge(badge_text, badge_tone)),
                )
                .child(theme.detail_text(stage_label)),
        );

    let transfer = match stage {
        official::Stage::Downloading(done, total) => {
            Some(download_bar(done, total, cancelled, theme))
        }
        official::Stage::CheckingVersion
        | official::Stage::Extracting
        | official::Stage::Outdated { .. }
        | official::Stage::Verifying
        | official::Stage::Cleaning => None,
    };

    let note_icon = match note_tone {
        Tone::Warn => I::TriangleAlert,
        Tone::Info => I::Info,
        _ => I::ShieldCheck,
    };

    let can_cancel = !cancelled
        && !matches!(
            stage,
            official::Stage::Cleaning | official::Stage::Outdated { .. }
        );
    let cancel_row = can_cancel.then(|| {
        stack()
            .w_full()
            .min_w_0()
            .gap(px(8.0))
            .child(theme.divider())
            .child(
                ToolsTheme::wrap_row(8.0)
                    .child(theme.control(
                        "cancel-package",
                        Desk::cancel_package,
                        Some(I::X),
                        "取消验证",
                        ButtonKind::Secondary,
                        cx,
                    ))
                    .child(
                        theme
                            .note("取消后会在当前步骤可中断时停止，并清理临时文件。")
                            .flex_1(),
                    ),
            )
    });

    theme
        .card_for(width)
        .child(header)
        .child(
            theme
                .subcard()
                .child(theme.step_bar(STEPS.into_iter().zip(states))),
        )
        .children(transfer)
        .child(theme.banner(note_icon, note_tone, note))
        .children(cancel_row)
}
pub(super) fn format_mib(bytes: u64) -> String {
    let mib = bytes as f64 / MIB;
    if bytes > 0 && mib < 0.1 {
        "< 0.1 MiB".to_string()
    } else {
        format!("{mib:.1} MiB")
    }
}

fn step_index(stage: &official::Stage) -> usize {
    match stage {
        official::Stage::CheckingVersion => 0,
        official::Stage::Downloading(_, _) => 1,
        official::Stage::Extracting
        | official::Stage::Verifying
        | official::Stage::Outdated { .. } => 2,
        official::Stage::Cleaning => 3,
    }
}

fn step_states(idx: usize, cancelled: bool) -> [StepState; 4] {
    std::array::from_fn(|i| match (cancelled, i.cmp(&idx)) {
        (true, Ordering::Equal) => StepState::Cancelling,
        (_, Ordering::Greater) => StepState::Pending,
        (_, Ordering::Less) => StepState::Done,
        (false, Ordering::Equal) => StepState::Active,
    })
}

fn status_badge(stage: &official::Stage, cancelled: bool) -> (&'static str, Tone) {
    if cancelled {
        ("正在取消", Tone::Warn)
    } else if matches!(stage, official::Stage::Cleaning) {
        ("收尾中", Tone::Info)
    } else {
        ("验证中", Tone::Info)
    }
}

fn stage_copy(stage: &official::Stage, cancelled: bool) -> (&'static str, &'static str, Tone) {
    let label = match stage {
        official::Stage::CheckingVersion => "核对下载来源和版本",
        official::Stage::Downloading(_, _) => "下载安装包",
        official::Stage::Extracting => "解压安装包",
        official::Stage::Verifying => "核对发布者与版本",
        official::Stage::Outdated { .. } => "安装包版本偏旧",
        official::Stage::Cleaning => "清理临时文件",
    };
    let (note, tone) = match (stage, cancelled) {
        (official::Stage::Cleaning, true) => ("已停止验证，正在清理临时目录中的文件。", Tone::Warn),
        (_, true) => (
            "已请求取消，将在当前步骤可中断时停止并清理临时文件。",
            Tone::Warn,
        ),
        (official::Stage::CheckingVersion, false) => {
            ("正在核对可用的安装包与版本信息。", Tone::Neutral)
        }
        (official::Stage::Downloading(done, total), false) => {
            if *total > 0 && *done >= *total {
                ("安装包已下载完成，即将进入核对阶段。", Tone::Info)
            } else {
                (
                    "正在下载到临时目录，核对完成后会清理，不会安装。",
                    Tone::Neutral,
                )
            }
        }
        (official::Stage::Extracting, false) => (
            "正在临时目录解压安装包，准备核对发布者与版本。",
            Tone::Neutral,
        ),
        (official::Stage::Outdated { .. }, false) => {
            ("安装包版本低于厂商公布的版本，正在停止验证。", Tone::Warn)
        }
        (official::Stage::Verifying, false) => {
            ("正在核对发布者签名与版本，不会执行软件。", Tone::Neutral)
        }
        (official::Stage::Cleaning, false) => {
            ("核对已结束，正在清理临时目录中的文件。", Tone::Info)
        }
    };
    (label, note, tone)
}

pub(super) fn download_bar(done: u64, total: u64, cancelled: bool, theme: ToolsTheme) -> Div {
    let tone = if cancelled { Tone::Warn } else { Tone::Info };
    if total == 0 {
        let downloaded = if done == 0 {
            "正在等待下载数据".to_string()
        } else {
            let size = format_mib(done);
            format!("已下载 {size}")
        };
        return theme
            .subcard()
            .child(
                ToolsTheme::wrap_row(8.)
                    .justify_between()
                    .child(theme.detail_text(downloaded))
                    .child(theme.note("总大小未知")),
            )
            .child(theme.progress_indeterminate(tone));
    }
    let ratio = download_ratio(done, total);
    let percent = download_percent(done, total);
    let done_mib = done as f64 / MIB;
    let total_mib = total as f64 / MIB;
    let summary = format!("{done_mib:.1} / {total_mib:.1} MiB");
    theme
        .subcard()
        .child(
            ToolsTheme::wrap_row(8.)
                .justify_between()
                .child(theme.detail_text(summary).font_weight(FontWeight::MEDIUM))
                .child(
                    theme
                        .note(format!("{percent}%"))
                        .text_color(rgb(theme.tone_colors(tone).0)),
                ),
        )
        .child(theme.progress_bar(ratio, tone))
}

fn download_ratio(done: u64, total: u64) -> f32 {
    if total == 0 {
        return 0.0;
    }
    (done.min(total) as f64 / total as f64).clamp(0.0, 1.0) as f32
}

fn download_percent(done: u64, total: u64) -> u8 {
    if total == 0 {
        return 0;
    }
    if done >= total {
        return 100;
    }
    let pct = u128::from(done) * 100 / u128::from(total);
    pct.min(99) as u8
}

#[cfg(test)]
mod tests {
    use super::{StepState, download_percent, download_ratio, step_states};

    #[test]
    fn percent_is_never_complete_before_the_last_byte() {
        assert_eq!(download_percent(10, 0), 0);
        assert_eq!(download_percent(1, 3), 33);
        assert_eq!(download_percent(u64::MAX - 1, u64::MAX), 99);
        assert_eq!(download_percent(300, 300), 100);
        assert_eq!(download_ratio(101, 100), 1.);
        assert!(matches!(
            step_states(1, true),
            [
                StepState::Done,
                StepState::Cancelling,
                StepState::Pending,
                StepState::Pending
            ]
        ));
    }
}
