use super::theme::{ButtonKind, Tone, ToolsTheme};
use super::*;

const PROBE_LABEL: &str = "检查文件夹是否可写";
const PROBE_DESC: &str = "在可检查的文件夹短暂创建测试文件，随后删除。";
const EXISTING_DESC: &str = "选择后会先检查项目范围。";
const STARTER_DESC: &str = "先确认保存位置。新建后不会自动打开。";
const CONFIRM_RULES: &str =
    "自动分配文件夹名称，不覆盖已有项目。新建时会检查可写性，取消后不创建。";
const CONFIRM_LAUNCH: &str = "创建后还需确认是否打开终端。";

struct ProbeCopy {
    badge: &'static str,
    action: &'static str,
    icon: I,
    tone: Tone,
}

struct ConfirmCopy {
    badge: &'static str,
    tone: Tone,
    location: &'static str,
}

fn shows_probe(tool: Tool) -> bool {
    tool != Tool::AntigravityCli
}

fn probe_copy(probe: bool) -> ProbeCopy {
    if probe {
        ProbeCopy {
            badge: "已开启",
            action: "关闭",
            icon: I::X,
            tone: Tone::Ok,
        }
    } else {
        ProbeCopy {
            badge: "已关闭",
            action: "开启",
            icon: I::Check,
            tone: Tone::Neutral,
        }
    }
}

fn confirm_copy(documents: bool) -> ConfirmCopy {
    if documents {
        ConfirmCopy {
            badge: "文档目录",
            tone: Tone::Ok,
            location: "优先使用文档目录下的 XingmangProjects。若系统明确拒绝写入，会改用主目录。",
        }
    } else {
        ConfirmCopy {
            badge: "主目录",
            tone: Tone::Warn,
            location: "将在主目录下的 XingmangProjects 中创建。",
        }
    }
}

pub(super) fn render(
    tool: Tool,
    probe: bool,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let header = theme.section_header(
        I::FolderOpen,
        "选择项目文件夹",
        Some((tool.title(), Tone::Info)),
    );

    let mut existing = theme.subcard().flex_shrink_0().child(
        ToolsTheme::wrap_row(10.)
            .justify_between()
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(theme.title("已有项目"))
                    .child(theme.detail_text(EXISTING_DESC).w_full()),
            )
            .child(theme.control(
                "choose-existing",
                Desk::choose_existing,
                Some(I::FolderOpen),
                "选择已有项目",
                ButtonKind::Primary,
                cx,
            )),
    );

    if shows_probe(tool) {
        let ui = probe_copy(probe);
        let probe_border = theme.tone_colors(ui.tone).2;
        let switch = theme.code_box().border_color(rgb(probe_border)).child(
            ToolsTheme::wrap_row(8.)
                .justify_between()
                .child(
                    stack()
                        .flex_1()
                        .min_w_0()
                        .gap(px(4.))
                        .child(
                            row()
                                .flex_wrap()
                                .items_center()
                                .gap(px(8.))
                                .child(theme.body(PROBE_LABEL).font_weight(FontWeight::MEDIUM))
                                .child(theme.badge(ui.badge, ui.tone)),
                        )
                        .child(theme.note(PROBE_DESC).w_full()),
                )
                .child(
                    theme
                        .control(
                            "location-probe",
                            Desk::toggle_probe,
                            Some(ui.icon),
                            ui.action,
                            ButtonKind::Secondary,
                            cx,
                        )
                        .aria_toggled(if probe { Toggled::True } else { Toggled::False }),
                ),
        );
        existing = existing.child(theme.divider()).child(switch);
    }

    let starter = theme.subcard().flex_shrink_0().child(
        ToolsTheme::wrap_row(10.)
            .justify_between()
            .child(
                stack()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .child(theme.title("空白项目"))
                    .child(theme.detail_text(STARTER_DESC).w_full()),
            )
            .child(theme.control(
                "prepare-starter",
                Desk::prepare_starter,
                Some(I::ArrowRight),
                "新建项目文件夹",
                ButtonKind::Secondary,
                cx,
            )),
    );
    let footer = ToolsTheme::wrap_row(10.)
        .justify_between()
        .child(theme.control(
            "location-cancel",
            Desk::dismiss_tool,
            Some(I::X),
            "取消",
            ButtonKind::Secondary,
            cx,
        ));

    theme
        .card_for(width)
        .child(header)
        .child(theme.divider())
        .child(existing)
        .child(starter)
        .child(theme.divider())
        .child(footer)
}

pub(super) fn confirm(
    tool: Tool,
    documents: bool,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let copy = confirm_copy(documents);
    let header = theme.section_header(
        I::FolderOpen,
        "确认新建项目文件夹",
        Some((tool.title(), Tone::Info)),
    );
    let summary = theme
        .subcard()
        .flex_shrink_0()
        .child(
            ToolsTheme::wrap_row(8.)
                .justify_between()
                .child(theme.title("目标位置"))
                .child(theme.badge(copy.badge, copy.tone)),
        )
        .child(theme.body(copy.location).w_full())
        .child(theme.note(CONFIRM_RULES).w_full());
    let launch_note = theme
        .banner(I::Info, Tone::Warn, CONFIRM_LAUNCH)
        .flex_shrink_0();
    let actions = ToolsTheme::wrap_row(10.)
        .child(theme.control(
            "starter-approve",
            Desk::approve_tool,
            Some(I::Check),
            "确认新建",
            ButtonKind::Primary,
            cx,
        ))
        .child(theme.control(
            "starter-cancel",
            Desk::dismiss_tool,
            Some(I::X),
            "取消",
            ButtonKind::Secondary,
            cx,
        ));

    theme
        .card_for(width)
        .child(header)
        .child(theme.divider())
        .child(summary)
        .child(launch_note)
        .child(theme.divider())
        .child(actions)
}

#[cfg(test)]
mod tests {
    use super::{
        CONFIRM_LAUNCH, CONFIRM_RULES, I, PROBE_DESC, STARTER_DESC, Tone, Tool, ToolsTheme,
        confirm_copy, probe_copy, shows_probe,
    };

    #[test]
    fn probe_and_starter_rules() {
        assert!(!shows_probe(Tool::AntigravityCli));
        let (off, on) = (probe_copy(false), probe_copy(true));
        assert_eq!(
            (off.badge, off.action, off.tone),
            ("已关闭", "开启", Tone::Neutral)
        );
        assert_eq!((on.badge, on.action, on.tone), ("已开启", "关闭", Tone::Ok));
        for theme in [ToolsTheme::new(true), ToolsTheme::new(false)] {
            assert_eq!(theme.tone_colors(off.tone).2, theme.line);
            assert_ne!(theme.tone_colors(on.tone).2, theme.line);
        }
        assert!(matches!(off.icon, I::Check) && matches!(on.icon, I::X));
        assert_eq!(PROBE_DESC, "在可检查的文件夹短暂创建测试文件，随后删除。");
        assert!(STARTER_DESC.contains("不会自动打开") && STARTER_DESC.contains("确认"));
    }

    #[test]
    fn confirm_rules_hide_personal_paths() {
        let (docs, home) = (confirm_copy(true), confirm_copy(false));
        assert_eq!(
            (docs.badge, docs.tone, home.badge, home.tone),
            ("文档目录", Tone::Ok, "主目录", Tone::Warn)
        );
        assert!(
            docs.location.contains("文档目录")
                && docs.location.contains("明确拒绝")
                && docs.location.contains("主目录")
        );
        assert!(home.location.contains("主目录") && !home.location.contains("明确拒绝"));
        for line in [docs.location, home.location, CONFIRM_RULES, CONFIRM_LAUNCH] {
            assert!(!line.contains(":\\") && !line.contains('/') && !line.contains('~'));
        }
        assert!(
            [docs.location, home.location]
                .iter()
                .all(|line| line.contains("XingmangProjects"))
                && CONFIRM_RULES.contains("不覆盖已有项目")
        );
        assert!(CONFIRM_RULES.contains("可写性") && CONFIRM_RULES.contains("取消后不创建"));
        assert!(CONFIRM_LAUNCH.contains("确认是否打开终端"));
    }
}
