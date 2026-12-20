//! Runtime evidence is read-only. A package check never replaces a local scan.
use super::package_check::format_mib as mib;
use super::runtime::{Phase, Report, Review, Source};
use super::theme::{ButtonKind, StepState, Tone, ToolsTheme};
use super::*;
use distribution::node_sources::{NodeProgress, PINNED_VERSION, Platform};

const LIMITS: &str =
    "只核验安装包，完成或取消后清理暂存文件。不会安装 Node.js、运行 npm 或修改 PATH。";

fn source_note(source: Source) -> &'static str {
    match source {
        Source::Official => "仅访问 nodejs.org，失败时不会切换到镜像。",
        Source::Mirror => "仅访问 npmmirror.com 及其下载节点，失败时不会切换到官网。",
    }
}

fn host_copy(review: Review) -> (String, &'static str) {
    let arch = review.target.architecture();
    if review.platform == Platform::Mac {
        (
            format!("macOS · {arch} · {PINNED_VERSION}"),
            "下载并解压固定版本，核对摘要及开发者签名后，仅运行已验签的 node --version 复核版本。",
        )
    } else {
        (
            format!("Windows · {arch} · LTS"),
            "读取版本和校验清单，下载匹配的 MSI，核对 SHA-256 摘要及发布者签名，再重新读取文件复检。不启动安装器。",
        )
    }
}

fn evidence_label(evidence: Option<Evidence>, scanning: bool) -> (&'static str, Tone) {
    if scanning {
        return ("检测中", Tone::Info);
    }
    match evidence {
        None => ("未检测", Tone::Neutral),
        Some(e) => (
            e.label(),
            match e {
                Evidence::Found => Tone::Info,
                Evidence::NotDetected => Tone::Neutral,
                Evidence::Unconfirmed => Tone::Warn,
            },
        ),
    }
}

impl Desk {
    pub(super) fn runtime_review(
        &self,
        review: Review,
        width: f32,
        theme: ToolsTheme,
        cx: &Context<Self>,
    ) -> Div {
        let scanning = self.scanning();
        let scan = self.scan.as_ref().filter(|_| !scanning);
        let needs_node = planner::plan(
            review.platform,
            std::env::consts::ARCH,
            &[self.manager.tool],
        )
        .iter()
        .any(|step| step.kind == planner::StepKind::NodeRuntime);
        let hints = ToolsTheme::wrap_row(8.).children(RUNTIMES.map(|runtime| {
            let (label, tone) = evidence_label(scan.map(|s| s.runtime(runtime)), scanning);
            theme.badge(format!("{} · {label}", runtime.title()), tone)
        }));
        let local = theme
            .subcard()
            .child(
                ToolsTheme::wrap_row(8.)
                    .child(theme.title("本机运行环境"))
                    .when(scan.is_some_and(Detection::is_cached), |d| {
                        d.child(theme.badge("上次检测", Tone::Neutral))
                    }),
            )
            .child(hints)
            .child(theme.note(if needs_node {
                "通过 npm 安装这个工具时需要 Node.js 和 npm。发现入口不代表版本可用。"
            } else {
                "当前工具无需 Node.js，核验可选。发现入口不代表版本可用。"
            }));
        let sources = theme.segment_group().children(
            [
                ("runtime-official", Source::Official),
                ("runtime-mirror", Source::Mirror),
            ]
            .map(|(id, source)| {
                theme
                    .segment(
                        theme.action(id, move |s, _, c| s.runtime_source(source, c), cx),
                        review.source == source,
                    )
                    .child(source.label())
            }),
        );
        let (host, detail) = host_copy(review);
        let download = theme
            .subcard()
            .child(
                ToolsTheme::wrap_row(8.)
                    .child(theme.title("本次下载来源"))
                    .child(sources),
            )
            .child(theme.note(source_note(review.source)))
            .child(theme.detail_text(detail));
        let actions = ToolsTheme::wrap_row(9.)
            .child(theme.control(
                "runtime-confirm",
                move |s, w, c| s.approve_runtime(review, w, c),
                Some(I::CloudDownload),
                if review.platform == Platform::Mac {
                    "下载并运行版本核验"
                } else {
                    "下载并核验安装包"
                },
                ButtonKind::Primary,
                cx,
            ))
            .child(theme.control(
                "runtime-dismiss",
                Self::dismiss_tool,
                Some(I::X),
                "取消",
                ButtonKind::Secondary,
                cx,
            ));
        theme
            .card_for(width)
            .child(theme.section_header(
                I::Box,
                "核验 Node.js 安装包",
                Some(("不安装", Tone::Info)),
            ))
            .child(local)
            .child(theme.title(host))
            .child(download)
            .child(theme.banner(I::ShieldCheck, Tone::Info, LIMITS))
            .child(actions)
    }
}

fn progress_label(phase: Phase) -> (usize, &'static str) {
    match phase {
        Phase::Preparing(NodeProgress::Resolving) => (0, "正在确定安装包版本"),
        Phase::Preparing(NodeProgress::Downloading { .. }) => (1, "正在下载 Node.js 安装包"),
        Phase::Preparing(NodeProgress::Verifying) => (2, "正在核对安装包摘要和签名"),
        Phase::Preparing(NodeProgress::Extracting) => (2, "正在解压并检查安装包"),
        Phase::Preparing(NodeProgress::CheckingVersion) => (2, "正在核对开发者签名和版本"),
        Phase::Rechecking => (3, "正在复检暂存文件"),
        Phase::Cleaning => (4, "正在清理暂存文件"),
    }
}

pub(super) fn progress(active: &Active, width: f32, theme: ToolsTheme, cx: &Context<Desk>) -> Div {
    let Some(job) = &active.runtime else {
        return theme
            .card_for(width)
            .child(theme.note("正在准备核验任务。"));
    };
    let phase = job.phase();
    let cleaning = phase == Phase::Cleaning;
    let cancelled = active.cancel.load(Ordering::Acquire);
    let (current, label) = progress_label(phase);
    let steps = ["准备", "下载", "核验", "复检", "清理"]
        .into_iter()
        .enumerate()
        .map(|(i, label)| {
            let state = if i == current {
                if cancelled && !cleaning {
                    StepState::Cancelling
                } else {
                    StepState::Active
                }
            } else if i < current && !cancelled && !cleaning {
                StepState::Done
            } else {
                StepState::Pending
            };
            (label, state)
        });
    let mut card = theme
        .card_for(width)
        .child(theme.section_header(
            I::Box,
            "核验 Node.js 安装包",
            Some((job.review.source.label(), Tone::Info)),
        ))
        .child(theme.step_bar(steps))
        .child(theme.title(if cancelled && !cleaning {
            "正在取消，等待当前步骤停止"
        } else {
            label
        }));
    if let Phase::Preparing(NodeProgress::Downloading { bytes, total }) = phase {
        if let Some(total) = total.filter(|&n| n > 0) {
            card = card
                .child(theme.detail_text(format!("{} / {}", mib(bytes), mib(total))))
                .child(theme.progress_bar(bytes as f32 / total as f32, Tone::Info));
        } else {
            card = card
                .child(theme.detail_text(format!("已下载 {}", mib(bytes))))
                .child(theme.progress_indeterminate(Tone::Info));
        }
    }
    card.child(theme.note(LIMITS))
        .when(!cleaning && !cancelled, |d| {
            d.child(ToolsTheme::wrap_row(8.).child(theme.control(
                "runtime-cancel",
                Desk::cancel_runtime,
                Some(I::X),
                "取消核验",
                ButtonKind::Secondary,
                cx,
            )))
        })
}

pub(super) fn result(report: &Report, width: f32, theme: ToolsTheme, cx: &Context<Desk>) -> Div {
    let details = format!(
        "Node.js {} · {} · {} · {}",
        report.version,
        report.review.target.architecture(),
        report.review.source.label(),
        mib(report.bytes)
    );
    let note = theme.banner(
        I::Info,
        Tone::Info,
        "已清理暂存文件。未安装运行环境，未修改 PATH。核验结果不代表本机的 Node.js 和 npm 可用。",
    );
    theme
        .card_for(width)
        .child(theme.section_header(
            I::CircleCheck,
            "Node.js 安装包复检通过",
            Some(("已清理", Tone::Ok)),
        ))
        .child(theme.detail_text(details))
        .child(note)
        .child(ToolsTheme::wrap_row(8.).child(theme.control(
            "runtime-done",
            Desk::dismiss_tool,
            Some(I::Check),
            "完成",
            ButtonKind::Primary,
            cx,
        )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use distribution::node_sources::Target as NodeTarget;

    #[test]
    fn only_macos_authorizes_running_the_signed_version_probe() {
        let host = |platform| {
            host_copy(Review {
                platform,
                target: NodeTarget::new(platform, "aarch64").unwrap(),
                source: Source::Official,
            })
        };
        let (name, detail) = host(Platform::Mac);
        assert!(name.contains(PINNED_VERSION) && name.contains("arm64"));
        assert!(detail.contains("已验签") && detail.contains("node --version"));
        let (name, detail) = host(Platform::Windows);
        assert!(name.contains("Windows") && name.contains("LTS"));
        assert!(detail.contains("不启动安装器") && !detail.contains("--version"));
        assert!(LIMITS.contains("PATH") && LIMITS.contains("不会安装"));
    }

    #[test]
    fn runtime_file_hints_never_imply_readiness_or_a_missing_installation() {
        assert_eq!(evidence_label(None, false).0, "未检测");
        assert_eq!(evidence_label(Some(Evidence::Found), true).0, "检测中");
        for hint in [
            Evidence::Found,
            Evidence::Unconfirmed,
            Evidence::NotDetected,
        ] {
            assert_eq!(evidence_label(Some(hint), false).0, hint.label());
        }
        assert_eq!(progress_label(Phase::Rechecking).0, 3);
        assert_eq!(progress_label(Phase::Cleaning).0, 4);
    }
}
