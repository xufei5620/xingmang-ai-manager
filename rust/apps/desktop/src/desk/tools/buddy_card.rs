use super::theme::{ButtonKind, LayoutSize, Tone, ToolsTheme};
use super::*;
use xingmang_desktop_install::inventory::{BuddyApp, Edition};

#[derive(Clone, Copy)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
enum BadgeTone {
    Grey,
    Gold,
    Mint,
}

#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
struct BuddyRow {
    edition: &'static str,
    selected: bool,
    version: String,
    running: &'static str,
    running_tone: BadgeTone,
}

#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
struct BuddyView {
    status: &'static str,
    status_tone: BadgeTone,
    button: &'static str,
    rows: Vec<BuddyRow>,
    hint: &'static str,
}

pub(super) fn render(
    local: Option<&[BuddyApp]>,
    international: bool,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let compact = LayoutSize::from_width(width).is_compact();
    let view = build_view(local, international);

    let header_tags = ToolsTheme::inline_wrap(6.0)
        .child(theme.title("本机副本"))
        .child(theme.badge(view.status, map_tone(view.status_tone)));

    let top = ToolsTheme::wrap_row(8.0)
        .justify_between()
        .child(header_tags)
        .child(theme.control(
            "buddy-local",
            Desk::probe_desktop,
            Some(I::Monitor),
            view.button,
            ButtonKind::Secondary,
            cx,
        ));

    let mut section = theme
        .subcard()
        .p(px(if compact { 10.0 } else { 12.0 }))
        .gap(px(8.0))
        .child(top);

    if !view.rows.is_empty() {
        let rows = stack().w_full().min_w_0().gap(px(6.0)).children(
            view.rows
                .into_iter()
                .map(|item| render_row(item, compact, theme)),
        );
        section = section.child(rows);
    }

    if matches!(view.status_tone, BadgeTone::Gold) {
        section.child(theme.banner(I::Info, Tone::Warn, view.hint))
    } else {
        section.child(theme.detail_text(view.hint))
    }
}

fn map_tone(tone: BadgeTone) -> Tone {
    match tone {
        BadgeTone::Grey => Tone::Neutral,
        BadgeTone::Gold => Tone::Warn,
        BadgeTone::Mint => Tone::Ok,
    }
}

fn render_row(row_view: BuddyRow, compact: bool, theme: ToolsTheme) -> Div {
    let surface = if row_view.selected {
        theme.active
    } else {
        theme.panel
    };
    let border = if row_view.selected {
        theme.accent_border
    } else {
        theme.line
    };

    let mut left = ToolsTheme::inline_wrap(6.0).child(theme.badge(row_view.edition, Tone::Info));
    if row_view.selected {
        left = left.child(theme.badge("当前选中", Tone::Accent));
    }

    let right = ToolsTheme::inline_wrap(6.0)
        .child(theme.badge(row_view.version, Tone::Neutral))
        .child(theme.badge(row_view.running, map_tone(row_view.running_tone)));

    let top = ToolsTheme::wrap_row(8.0)
        .justify_between()
        .child(left)
        .child(right);

    stack()
        .w_full()
        .min_w_0()
        .px(px(if compact { 10.0 } else { 12.0 }))
        .py(px(8.0))
        .gap(px(4.0))
        .rounded(px(8.0))
        .border_1()
        .border_color(rgb(border))
        .bg(rgb(surface))
        .child(top)
}

fn selected_edition(international: bool) -> Edition {
    if international {
        Edition::International
    } else {
        Edition::Domestic
    }
}

fn edition_label(edition: Edition) -> &'static str {
    match edition {
        Edition::Domestic => "国内版",
        Edition::International => "海外版",
    }
}

fn edition_rank(edition: Edition) -> u8 {
    match edition {
        Edition::Domestic => 0,
        Edition::International => 1,
    }
}

fn format_version(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "版本未知".to_owned()
    } else if trimmed.starts_with(['v', 'V']) {
        trimmed.to_owned()
    } else {
        format!("v{trimmed}")
    }
}

fn running_status(running: Option<bool>) -> (&'static str, BadgeTone) {
    match running {
        Some(true) => ("运行中", BadgeTone::Mint),
        Some(false) => ("未运行", BadgeTone::Grey),
        None => ("运行状态未知", BadgeTone::Grey),
    }
}

fn build_view(local: Option<&[BuddyApp]>, international: bool) -> BuddyView {
    let Some(apps) = local else {
        return BuddyView {
            status: "未检测",
            status_tone: BadgeTone::Grey,
            button: "检测本机",
            rows: Vec::new(),
            hint: "点击「检测本机」查看已安装的版本。星芒不自动安装 WorkBuddy。",
        };
    };

    if apps.is_empty() {
        return BuddyView {
            status: "未检测到",
            status_tone: BadgeTone::Grey,
            button: "重新检测",
            rows: Vec::new(),
            hint: "未在本机检测到 WorkBuddy，请自行安装，安装完成后点击「重新检测」。",
        };
    }

    let selected = selected_edition(international);
    let has_domestic = apps.iter().any(|app| app.edition == Edition::Domestic);
    let has_international = apps.iter().any(|app| app.edition == Edition::International);
    let coexisting = has_domestic && has_international;
    let selected_found = apps.iter().any(|app| app.edition == selected);

    let mut ordered: Vec<_> = apps.iter().collect();
    ordered.sort_by_key(|app| edition_rank(app.edition));

    let rows = ordered
        .into_iter()
        .map(|app| {
            let (running, running_tone) = running_status(app.running);
            BuddyRow {
                edition: edition_label(app.edition),
                selected: app.edition == selected,
                version: format_version(&app.version),
                running,
                running_tone,
            }
        })
        .collect();

    let (status, status_tone, hint) = if coexisting {
        let hint = if international {
            "检测到两个版本。可在上方切换当前选中的海外版。"
        } else {
            "检测到两个版本。可在上方切换当前选中的国内版。"
        };
        ("国内/海外版并存", BadgeTone::Mint, hint)
    } else if selected_found {
        (
            "已检测到",
            BadgeTone::Mint,
            "安装或退出应用后，可点「重新检测」刷新状态。",
        )
    } else {
        let hint = if international {
            "仅检测到国内版。当前选中海外版，可在上方切换。"
        } else {
            "仅检测到海外版。当前选中国内版，可在上方切换。"
        };
        ("当前版别未检测到", BadgeTone::Gold, hint)
    };

    BuddyView {
        status,
        status_tone,
        button: "重新检测",
        rows,
        hint,
    }
}

#[cfg(test)]
mod tests {
    use super::{BadgeTone, BuddyApp, BuddyRow, Edition, build_view, format_version};

    fn app(edition: Edition, version: &str, running: Option<bool>) -> BuddyApp {
        BuddyApp {
            edition,
            version: version.to_owned(),
            running,
        }
    }

    #[test]
    fn initial_state_explains_manual_probe_only() {
        for international in [false, true] {
            let view = build_view(None, international);
            assert_eq!(view.status, "未检测");
            assert_eq!(view.status_tone, BadgeTone::Grey);
            assert_eq!(view.button, "检测本机");
            assert!(view.rows.is_empty());
            assert!(view.hint.contains("检测本机"));
            assert!(view.hint.contains("不自动"));
        }
    }

    #[test]
    fn empty_probe_prompts_manual_install() {
        for international in [false, true] {
            let view = build_view(Some(&[]), international);
            assert_eq!(view.status, "未检测到");
            assert_eq!(view.status_tone, BadgeTone::Grey);
            assert_eq!(view.button, "重新检测");
            assert!(view.rows.is_empty());
            assert!(view.hint.contains("自行安装"));
            assert!(view.hint.contains("重新检测"));
        }
    }

    #[test]
    fn single_matching_edition_shows_version_running_and_selected() {
        let apps = [app(Edition::Domestic, "1.2.3", Some(true))];
        let view = build_view(Some(&apps), false);

        assert_eq!(view.status, "已检测到");
        assert_eq!(view.status_tone, BadgeTone::Mint);
        assert_eq!(view.button, "重新检测");
        assert_eq!(
            view.rows,
            [BuddyRow {
                edition: "国内版",
                selected: true,
                version: "v1.2.3".to_owned(),
                running: "运行中",
                running_tone: BadgeTone::Mint,
            }]
        );
    }

    #[test]
    fn single_mismatched_edition_does_not_switch_selection() {
        let domestic = [app(Edition::Domestic, "v2.0.0", Some(false))];
        let intl_selected = build_view(Some(&domestic), true);
        assert_eq!(intl_selected.status, "当前版别未检测到");
        assert_eq!(intl_selected.status_tone, BadgeTone::Gold);
        assert_eq!(intl_selected.rows.len(), 1);
        assert_eq!(intl_selected.rows[0].edition, "国内版");
        assert!(!intl_selected.rows[0].selected);
        assert_eq!(intl_selected.rows[0].version, "v2.0.0");
        assert_eq!(intl_selected.rows[0].running, "未运行");
        assert_eq!(intl_selected.rows[0].running_tone, BadgeTone::Grey);
        assert!(intl_selected.hint.contains("仅检测到国内版"));
        assert!(intl_selected.hint.contains("海外版"));

        let international = [app(Edition::International, "3.1.0", None)];
        let dom_selected = build_view(Some(&international), false);
        assert_eq!(dom_selected.status, "当前版别未检测到");
        assert_eq!(dom_selected.status_tone, BadgeTone::Gold);
        assert_eq!(dom_selected.rows.len(), 1);
        assert_eq!(dom_selected.rows[0].edition, "海外版");
        assert!(!dom_selected.rows[0].selected);
        assert_eq!(dom_selected.rows[0].version, "v3.1.0");
        assert_eq!(dom_selected.rows[0].running, "运行状态未知");
        assert_eq!(dom_selected.rows[0].running_tone, BadgeTone::Grey);
        assert!(dom_selected.hint.contains("仅检测到海外版"));
        assert!(dom_selected.hint.contains("国内版"));
    }

    #[test]
    fn coexisting_editions_occupy_separate_rows_and_mark_selected() {
        let apps = [
            app(Edition::International, "2.1.0", None),
            app(Edition::Domestic, "1.9.5", Some(true)),
        ];

        let domestic_view = build_view(Some(&apps), false);
        assert_eq!(domestic_view.status, "国内/海外版并存");
        assert_eq!(domestic_view.status_tone, BadgeTone::Mint);
        assert_eq!(domestic_view.button, "重新检测");
        assert_eq!(domestic_view.rows.len(), 2);
        assert_eq!(domestic_view.rows[0].edition, "国内版");
        assert!(domestic_view.rows[0].selected);
        assert_eq!(domestic_view.rows[0].version, "v1.9.5");
        assert_eq!(domestic_view.rows[0].running, "运行中");
        assert_eq!(domestic_view.rows[1].edition, "海外版");
        assert!(!domestic_view.rows[1].selected);
        assert_eq!(domestic_view.rows[1].version, "v2.1.0");
        assert_eq!(domestic_view.rows[1].running, "运行状态未知");
        assert!(domestic_view.hint.contains("当前选中的国内版"));

        let intl_view = build_view(Some(&apps), true);
        assert_eq!(intl_view.status, "国内/海外版并存");
        assert_eq!(intl_view.rows.len(), 2);
        assert_eq!(intl_view.rows[0].edition, "国内版");
        assert!(!intl_view.rows[0].selected);
        assert_eq!(intl_view.rows[1].edition, "海外版");
        assert!(intl_view.rows[1].selected);
        assert!(intl_view.hint.contains("当前选中的海外版"));
    }

    #[test]
    fn format_version_normalizes_prefix_and_handles_empty() {
        assert_eq!(format_version("1.2.3"), "v1.2.3");
        assert_eq!(format_version("v1.2.3"), "v1.2.3");
        assert_eq!(format_version("V1.2.3"), "V1.2.3");
        assert_eq!(format_version(" 1.2.3-beta.1 "), "v1.2.3-beta.1");
        assert_eq!(format_version(""), "版本未知");
        assert_eq!(format_version("   "), "版本未知");
    }

    #[test]
    fn copy_never_makes_unsupported_claims() {
        const FORBIDDEN: [&str; 6] = ["安装成功", "已连接", "自动连接", "自动关联", "下载", "关闭"];

        let domestic = [app(Edition::Domestic, "1.0.0", Some(true))];
        let international = [app(Edition::International, "2.0.0", Some(false))];
        let both = [
            app(Edition::Domestic, "1.0.0", Some(true)),
            app(Edition::International, "", None),
        ];
        let cases: [Option<&[BuddyApp]>; 5] = [
            None,
            Some(&[]),
            Some(&domestic),
            Some(&international),
            Some(&both),
        ];

        for local in cases {
            for intl in [false, true] {
                let view = build_view(local, intl);
                for word in FORBIDDEN {
                    assert!(!view.status.contains(word), "status contains {word}");
                    assert!(!view.button.contains(word), "button contains {word}");
                    assert!(!view.hint.contains(word), "hint contains {word}");
                    for row in &view.rows {
                        assert!(!row.edition.contains(word), "edition contains {word}");
                        assert!(!row.version.contains(word), "version contains {word}");
                        assert!(!row.running.contains(word), "running contains {word}");
                    }
                }
            }
        }
    }
}
