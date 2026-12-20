use super::theme::{StepState, Tone, ToolsTheme};
use super::*;
const ROLLBACK_WARNING: Tone = Tone::Bad;
const MIB: f64 = 1024.0 * 1024.0;
#[derive(Clone, Copy, Debug)]
struct Transfer {
    done: u64,
    total: u64,
    ratio: f32,
}
struct Model {
    labels: [&'static str; 4],
    states: [StepState; 4],
    transfer: Option<Transfer>,
    source: Option<&'static str>,
    note: &'static str,
    tone: Tone,
}

fn step_index(stage: Stage) -> Option<usize> {
    match stage {
        Stage::Preparing | Stage::NodeRuntime | Stage::NpmReference => Some(0),
        Stage::NpmResolve(_) => Some(1),
        Stage::Copying(_) | Stage::Downloading(_, _) => Some(1),
        Stage::NpmVerify
        | Stage::NpmOffline
        | Stage::NpmStage
        | Stage::Extracting
        | Stage::Checking => Some(2),
        Stage::Activating | Stage::Testing => Some(3),
        Stage::Reverting => None,
    }
}
fn step_states(stage: Stage, cancelling: bool) -> [StepState; 4] {
    let Some(idx) = step_index(stage) else {
        return [StepState::Reverting; 4];
    };
    std::array::from_fn(|i| match (cancelling, i.cmp(&idx)) {
        (true, std::cmp::Ordering::Equal) => StepState::Cancelling,
        (true, _) | (false, std::cmp::Ordering::Greater) => StepState::Pending,
        (false, std::cmp::Ordering::Less) => StepState::Done,
        (false, std::cmp::Ordering::Equal) => StepState::Active,
    })
}
fn transfer_of(stage: Stage, total: Option<u64>) -> Option<Transfer> {
    let done = match stage {
        Stage::Copying(d) | Stage::Downloading(_, d) => d,
        _ => return None,
    };
    let total = total.filter(|&t| t > 0)?;
    Some(Transfer {
        done,
        total,
        ratio: (done.min(total) as f64 / total as f64) as f32,
    })
}

fn build_model(stage: Stage, local: bool, total: Option<u64>, cancelling: bool) -> Model {
    let transfer = transfer_of(stage, total);
    let source = match stage {
        Stage::Downloading(o, _) | Stage::NpmResolve(o) => Some(o.label()),
        Stage::Copying(_) => Some(if local {
            "本地安装包"
        } else {
            "官方源"
        }),
        _ => None,
    };
    let (note, tone) = match stage {
        Stage::Reverting => ("这次安装没有完成，正在恢复之前的版本。", ROLLBACK_WARNING),
        _ if cancelling => ("当前步骤结束后将停止安装。", Tone::Warn),
        Stage::Preparing | Stage::NodeRuntime | Stage::NpmReference => {
            ("正在核对运行环境和依赖。", Tone::Neutral)
        }
        Stage::NpmResolve(_) => ("正在从选定的来源获取依赖。", Tone::Neutral),
        Stage::Copying(_) | Stage::Downloading(_, _) => match transfer {
            Some(t) if t.done >= t.total => ("安装包已就绪，接下来会校验文件。", Tone::Info),
            Some(_) => (
                if local {
                    "文件读完后会自动校验。"
                } else {
                    "下载完成后会自动校验文件。"
                },
                Tone::Neutral,
            ),
            None => ("正在获取安装文件。", Tone::Neutral),
        },
        Stage::NpmVerify
        | Stage::NpmOffline
        | Stage::NpmStage
        | Stage::Extracting
        | Stage::Checking => ("正在校验文件和依赖。", Tone::Neutral),
        Stage::Activating => ("校验通过，正在切换到新版本。", Tone::Info),
        Stage::Testing => ("正在启动工具，核对安装后的版本。", Tone::Info),
    };
    let labels = [
        "准备",
        if local { "读取文件" } else { "下载" },
        "核验",
        "切换与复检",
    ];
    Model {
        labels,
        states: step_states(stage, cancelling),
        transfer,
        source,
        note,
        tone,
    }
}

fn format_mib(t: Transfer) -> String {
    format!(
        "{:.1} / {:.1} MiB",
        t.done as f64 / MIB,
        t.total as f64 / MIB
    )
}

pub(super) fn render(
    stage: Stage,
    local: bool,
    total: Option<u64>,
    cancelling: bool,
    theme: ToolsTheme,
) -> Div {
    let m = build_model(stage, local, total, cancelling);
    let steps = theme.step_bar(m.labels.into_iter().zip(m.states));
    let mut root = theme.subcard().child(steps);
    if let Some(t) = m.transfer {
        let tone = if cancelling { Tone::Warn } else { Tone::Info };
        let meta = ToolsTheme::wrap_row(8.)
            .justify_between()
            .when_some(m.source, |d, source| d.child(theme.note(source)))
            .child(
                theme
                    .detail_text(format_mib(t))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(theme.text)),
            );
        root = root.child(meta).child(theme.progress_bar(t.ratio, tone));
    }
    let foot = ToolsTheme::wrap_row(8.)
        .justify_between()
        .when(m.transfer.is_none(), |d| {
            d.when_some(m.source, |r, source| {
                r.child(theme.detail_text(source).font_weight(FontWeight::MEDIUM))
            })
        })
        .child(
            theme
                .note(m.note)
                .text_color(rgb(theme.tone_colors(m.tone).0)),
        );
    root.child(foot)
}

#[cfg(test)]
mod tests {
    use super::{ROLLBACK_WARNING, Stage, StepState, Tone, build_model, format_mib, step_index};
    const MIB: u64 = 1024 * 1024;
    #[test]
    fn stage_order_and_mode_labels() {
        for s in [Stage::Preparing, Stage::NodeRuntime, Stage::NpmReference] {
            assert_eq!(step_index(s), Some(0));
        }
        for s in [
            Stage::NpmVerify,
            Stage::NpmOffline,
            Stage::NpmStage,
            Stage::Extracting,
            Stage::Checking,
        ] {
            assert_eq!(step_index(s), Some(2));
        }
        for s in [Stage::Activating, Stage::Testing] {
            assert_eq!(step_index(s), Some(3));
        }
        assert_eq!(
            (step_index(Stage::Copying(0)), step_index(Stage::Reverting)),
            (Some(1), None)
        );
        let (loc, net) = (
            build_model(Stage::Copying(0), true, None, false),
            build_model(Stage::Copying(0), false, None, false),
        );
        assert_eq!(
            (loc.labels[1], loc.source, net.labels[1], net.source),
            ("读取文件", Some("本地安装包"), "下载", Some("官方源"))
        );
        assert_eq!(
            build_model(Stage::Testing, false, None, false).states,
            [
                StepState::Done,
                StepState::Done,
                StepState::Done,
                StepState::Active
            ]
        );
    }
    #[test]
    fn shows_selected_registry_and_unknown_length_without_a_fake_percentage() {
        use super::distribution::Origin;
        let resolving = build_model(Stage::NpmResolve(Origin::Mirror), false, Some(1), false);
        assert_eq!(resolving.states[1], StepState::Active);
        assert_eq!(resolving.source, Some(Origin::Mirror.label()));
        assert!(resolving.transfer.is_none());
        let fetching = build_model(Stage::Downloading(Origin::Google, 60), false, None, false);
        assert_eq!(fetching.source, Some(Origin::Google.label()));
        assert!(fetching.transfer.is_none());
    }
    #[test]
    fn reverting_and_cancelling_never_done() {
        for cancel in [false, true] {
            let m = build_model(Stage::Reverting, false, Some(8 * MIB), cancel);
            assert!(
                m.transfer.is_none()
                    && m.states == [StepState::Reverting; 4]
                    && m.tone == ROLLBACK_WARNING
            );
        }
        let m = build_model(Stage::Testing, false, Some(8 * MIB), true);
        let c = build_model(Stage::Copying(4 * MIB), true, Some(8 * MIB), true);
        assert!(
            !m.states.contains(&StepState::Done)
                && m.states[3] == StepState::Cancelling
                && m.tone == Tone::Warn
        );
        assert!(
            !c.states.contains(&StepState::Done)
                && c.states[1] == StepState::Cancelling
                && c.transfer.is_some()
        );
    }
    #[test]
    fn transfer_mib_and_bounds() {
        for (s, tot) in [
            (Stage::Checking, Some(10 * MIB)),
            (Stage::Copying(MIB), None),
            (Stage::Copying(MIB), Some(0)),
        ] {
            let m = build_model(s, false, tot, false);
            assert!(m.transfer.is_none() && !m.note.contains('%'));
        }
        let half = build_model(Stage::Copying(5 * MIB), false, Some(10 * MIB), false);
        let t = half.transfer.expect("valid transfer");
        assert!(
            (t.ratio - 0.5).abs() < 1e-6
                && format_mib(t) == "5.0 / 10.0 MiB"
                && half.states[0] == StepState::Done
                && half.states[1] == StepState::Active
        );
        let over = build_model(Stage::Copying(12 * MIB), true, Some(10 * MIB), false);
        assert!(
            (over.transfer.expect("clamped").ratio - 1.0).abs() < 1e-6
                && over.states[1] == StepState::Active
                && over.states[2] == StepState::Pending
        );
    }
}
