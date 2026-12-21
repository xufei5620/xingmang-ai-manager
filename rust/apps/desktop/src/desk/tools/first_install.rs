use super::package_check::{download_bar, format_mib};
use super::theme::{ButtonKind, LayoutSize, StepState, Tone, ToolsTheme};
use super::*;
use distribution::desktop_sources::Source;
use std::cmp::Ordering;
use xingmang_desktop_install::official::{Receipt as Verified, Stage as Phase};

const STEPS: [&str; 5] = ["检查", "下载", "复核", "安装", "清理"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Mode {
    Unavailable,
    Preview,
    NeedProbe,
    Occupied,
    NeedPackage,
    NeedAccount,
    Ready,
}
pub(super) fn action(mode: Mode, width: f32, theme: ToolsTheme, cx: &Context<Desk>) -> Div {
    let compact = LayoutSize::from_width(width).is_compact();
    let (status, tone, hint) = mode_copy(mode, cfg!(target_os = "macos"));
    let mut top = ToolsTheme::wrap_row(8.0).justify_between().child(
        ToolsTheme::inline_wrap(6.)
            .child(theme.title("本机安装"))
            .child(theme.badge(status, tone)),
    );
    if can_request_install(mode) {
        top = top.child(theme.control(
            "first-install-request",
            Desk::request_desktop_add,
            Some(I::Check),
            "安装到本机",
            ButtonKind::Primary,
            cx,
        ));
    }
    theme
        .subcard()
        .p(px(if compact { 10.0 } else { 12.0 }))
        .gap(px(6.0))
        .child(top)
        .child(theme.note(hint))
}

pub(super) fn confirm(
    tool: Tool,
    receipt: &Verified,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let size = LayoutSize::from_width(width);
    let compact = size.is_compact();
    let title = tool.title();
    let is_macos = cfg!(target_os = "macos");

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
                .child(theme.heading(format!("安装 {title} 到本机")))
                .child(theme.note(confirm_detail(is_macos))),
        );

    let meta = ToolsTheme::wrap_row(6.0)
        .child(theme.badge("真实安装", Tone::Ok))
        .child(theme.badge(desktop_source::source_label(receipt.source), Tone::Accent))
        .child(theme.badge(format!("版本 {}", receipt.version), Tone::Info))
        .child(theme.badge(
            format!("重新下载 {}", format_mib(receipt.bytes)),
            Tone::Neutral,
        ));

    let notes = theme.subcard().gap(px(6.0)).children(
        install_notes(is_macos, tool)
            .into_iter()
            .enumerate()
            .map(|(idx, note)| {
                row()
                    .w_full()
                    .min_w_0()
                    .items_start()
                    .gap(px(8.0))
                    .child(theme.badge((idx + 1).to_string(), Tone::Neutral))
                    .child(theme.detail_text(note).flex_1())
            }),
    );

    let actions = ToolsTheme::wrap_row(9.0)
        .child(theme.control(
            "first-install-confirm",
            Desk::approve_tool,
            Some(I::Check),
            "确认安装到本机",
            ButtonKind::Primary,
            cx,
        ))
        .child(theme.control(
            "first-install-dismiss",
            Desk::dismiss_tool,
            Some(I::X),
            "取消",
            ButtonKind::Secondary,
            cx,
        ));

    theme
        .card_for(width)
        .child(header)
        .child(meta)
        .when(receipt.source == Source::StaleBucket, |view| {
            view.child(theme.banner(I::TriangleAlert, Tone::Warn, desktop_source::STALE_WARNING))
        })
        .child(notes)
        .child(theme.divider())
        .child(actions)
}

pub(super) fn progress(
    tool: Tool,
    phase: Phase,
    job: &Active,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let compact = LayoutSize::from_width(width).is_compact();
    let sealed = job.handoff.sealed();
    let cancelling = job.cancel.load(std::sync::atomic::Ordering::Acquire);
    let title = tool.title();
    let states = step_states(phase, sealed, cancelling);
    let (badge_text, badge_tone) = status_badge(phase, sealed, cancelling);
    let (stage_label, note, note_tone) = stage_copy(phase, sealed, cancelling);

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
                        .child(theme.heading(format!("安装 {title}")))
                        .child(theme.badge(job.desktop_source, Tone::Neutral))
                        .child(theme.badge(badge_text, badge_tone)),
                )
                .child(theme.detail_text(stage_label)),
        );

    let transfer = match (sealed, phase) {
        (false, Phase::Downloading(done, total)) => {
            Some(download_bar(done, total, cancelling, theme))
        }
        _ => None,
    };

    let note_icon = match note_tone {
        Tone::Warn => I::TriangleAlert,
        Tone::Info => I::Info,
        _ => I::ShieldCheck,
    };

    let cancel_row = can_cancel(phase, sealed, cancelling).then(|| {
        stack()
            .w_full()
            .min_w_0()
            .gap(px(8.0))
            .child(theme.divider())
            .child(
                ToolsTheme::wrap_row(8.0)
                    .child(theme.control(
                        "first-install-cancel",
                        Desk::cancel_package,
                        Some(I::X),
                        "取消安装",
                        ButtonKind::Secondary,
                        cx,
                    ))
                    .child(
                        theme
                            .note("检查、下载、解包与验签阶段可随时取消，取消后会清理临时文件。")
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
fn can_request_install(mode: Mode) -> bool {
    mode == Mode::Ready
}

fn can_cancel(phase: Phase, sealed: bool, cancelling: bool) -> bool {
    !sealed
        && !cancelling
        && matches!(
            phase,
            Phase::CheckingVersion
                | Phase::Downloading(_, _)
                | Phase::Extracting
                | Phase::Verifying
        )
}

fn mode_copy(mode: Mode, is_macos: bool) -> (&'static str, Tone, &'static str) {
    match mode {
        Mode::Unavailable => (
            "仅验证",
            Tone::Neutral,
            "当前系统暂不提供此应用的首次安装。",
        ),
        Mode::Preview => (
            "练习模式",
            Tone::Neutral,
            "可检测应用并验证官方安装包。本预览不会安装桌面应用。",
        ),
        Mode::NeedAccount => (
            "需要登录",
            Tone::Warn,
            "请先登录星芒账号，安装前会检查余额或订阅。",
        ),
        Mode::NeedProbe => (
            "首次安装",
            Tone::Info,
            "请先点「检测本机」，确认这台电脑尚未安装该应用。",
        ),
        Mode::Occupied => (
            "已检测到应用",
            Tone::Neutral,
            "保留当前程序，不执行覆盖安装。",
        ),
        Mode::NeedPackage => (
            "需验证安装包",
            Tone::Info,
            "请先验证安装包，再核对下载来源和版本。",
        ),
        Mode::Ready => (
            "可全新安装",
            Tone::Ok,
            if is_macos {
                "确认后安装到个人应用程序目录。"
            } else {
                "确认后仅为 Windows 当前用户安装。"
            },
        ),
    }
}

fn confirm_detail(macos: bool) -> &'static str {
    if macos {
        "应用将安装到个人应用程序目录（~/Applications）。"
    } else {
        "只为 Windows 当前用户安装，无需管理员权限。"
    }
}
const NOTES: [&str; 4] = [
    "只从上方已核验的来源重新下载。来源不可用、版本、签名或文件内容有变化时会停止。",
    "不会覆盖已安装的应用。星芒不会关闭其他程序，也不会自动打开新应用。",
    "只安装程序，不会写入中转地址、密钥或切换账号。预览区配置不会自动应用到本机。",
    "交给系统安装前可取消。开始安装后请等待系统确认结果。",
];

fn install_notes(macos: bool, tool: Tool) -> [&'static str; 4] {
    let mut notes = NOTES;
    if !macos && tool == Tool::AntigravityDesktop {
        notes[1] = "将运行 Google 的静默安装程序，可能创建快捷方式、注册更新程序或打开应用。";
    }
    notes
}

fn step_states_at(idx: usize, attention: bool) -> [StepState; 5] {
    std::array::from_fn(|i| match (attention, i.cmp(&idx)) {
        (true, Ordering::Equal) => StepState::Cancelling,
        (_, Ordering::Greater) => StepState::Pending,
        (_, Ordering::Less) => StepState::Done,
        (false, Ordering::Equal) => StepState::Active,
    })
}

fn step_states(phase: Phase, sealed: bool, cancelling: bool) -> [StepState; 5] {
    match phase {
        Phase::Outdated { .. } => step_states_at(2, true),
        Phase::Cleaning if sealed => [
            StepState::Pending,
            StepState::Pending,
            StepState::Pending,
            StepState::Pending,
            StepState::Active,
        ],
        Phase::Cleaning => [
            StepState::Pending,
            StepState::Pending,
            StepState::Pending,
            StepState::Pending,
            StepState::Cancelling,
        ],
        _ if sealed => step_states_at(3, false),
        Phase::CheckingVersion => step_states_at(0, cancelling),
        Phase::Downloading(_, _) => step_states_at(1, cancelling),
        Phase::Extracting | Phase::Verifying => step_states_at(2, cancelling),
    }
}

fn status_badge(phase: Phase, sealed: bool, cancelling: bool) -> (&'static str, Tone) {
    match phase {
        Phase::Outdated { .. } => ("版本不符", Tone::Warn),
        Phase::Cleaning if sealed => ("收尾中", Tone::Info),
        Phase::Cleaning if cancelling => ("正在取消", Tone::Warn),
        Phase::Cleaning => ("正在清理", Tone::Warn),
        _ if sealed => ("系统安装中", Tone::Info),
        _ if cancelling => ("正在取消", Tone::Warn),
        Phase::CheckingVersion
        | Phase::Downloading(_, _)
        | Phase::Extracting
        | Phase::Verifying => ("准备安装", Tone::Info),
    }
}

fn stage_copy(phase: Phase, sealed: bool, cancelling: bool) -> (&'static str, &'static str, Tone) {
    match phase {
        Phase::Cleaning => ("清理临时文件", "请等待系统返回结果。", Tone::Neutral),
        Phase::Outdated { .. } => ("已停止", "安装包版本低于厂商清单要求。", Tone::Warn),
        _ if sealed => (
            "正在安装并复检",
            "已交给系统安装，无法取消。请不要重复安装。",
            Tone::Warn,
        ),
        _ if cancelling => ("正在停止", "正在清理本次下载的临时文件。", Tone::Warn),
        Phase::CheckingVersion => (
            "准备安装",
            "复核当前账号、安装位置和官方版本。",
            Tone::Neutral,
        ),
        Phase::Downloading(_, _) => (
            "重新下载",
            "下载完成后会对照已验证的文件摘要。",
            Tone::Neutral,
        ),
        Phase::Extracting => ("解压安装包", "应用仍在临时目录中。", Tone::Neutral),
        Phase::Verifying => ("核对安装包", "检查发行者、版本和文件内容。", Tone::Neutral),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Mode, Phase, StepState, can_cancel, can_request_install, confirm_detail, stage_copy,
        step_states,
    };
    #[test]
    fn only_verified_and_unoccupied_online_installations_have_a_second_step() {
        for mode in [
            Mode::Unavailable,
            Mode::NeedProbe,
            Mode::Preview,
            Mode::Occupied,
            Mode::NeedPackage,
            Mode::NeedAccount,
        ] {
            assert!(!can_request_install(mode));
        }
        assert!(can_request_install(Mode::Ready));
        assert!(confirm_detail(true).contains("~/Applications"));
        assert!(confirm_detail(false).contains("当前用户"));
        use super::{Tool, install_notes};
        assert!(install_notes(false, Tool::AntigravityDesktop)[1].contains("静默安装"));
        assert!(!install_notes(true, Tool::AntigravityDesktop)[1].contains("静默安装"));
        assert!(!install_notes(false, Tool::CodexDesktop)[1].contains("静默安装"));
    }
    #[test]
    fn cleanup_and_native_handoff_never_offer_cancel_or_claim_success() {
        for phase in [
            Phase::CheckingVersion,
            Phase::Downloading(4, 7),
            Phase::Extracting,
            Phase::Verifying,
        ] {
            assert!(can_cancel(phase, false, false));
            assert!(!can_cancel(phase, true, false));
            assert!(!can_cancel(phase, false, true));
            assert!(stage_copy(phase, true, false).1.contains("无法取消"));
            assert_eq!(step_states(phase, true, false)[3], StepState::Active);
        }
        for sealed in [true, false] {
            assert!(!can_cancel(Phase::Cleaning, sealed, false));
            assert!(
                !stage_copy(Phase::Cleaning, sealed, false)
                    .1
                    .contains("成功")
            );
        }
    }
}
