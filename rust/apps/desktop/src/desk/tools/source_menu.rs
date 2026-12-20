use super::theme::{ButtonKind, LayoutSize, Tone, ToolsTheme};
use super::*;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub(super) enum Action {
    Account,
    Official,
    Manual,
    DeepSeek,
    More,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
struct Choice {
    action: Action,
    label: &'static str,
    description: &'static str,
    checked: bool,
    disabled: bool,
}

struct MenuSpec {
    tool_key: usize,
    tool_name: &'static str,
    choices: Vec<Choice>,
    note: Option<&'static str>,
    more: bool,
}

pub(super) fn chip(mode: ProfileMode) -> &'static str {
    match mode {
        ProfileMode::Account => "当前账号",
        ProfileMode::Original => "已撤回",
        ProfileMode::Manual => "自己的密钥",
        ProfileMode::DeepSeek(_) => "DeepSeek",
    }
}

fn status_hint(connected: bool) -> &'static str {
    if connected {
        "编辑中的来源，确认写入后才会生效"
    } else {
        "示例模式仅供练习，不会产生真实计费。"
    }
}

fn build(tool: Tool, mode: ProfileMode, connected: bool) -> MenuSpec {
    let acct = if connected {
        "按用量从当前账号扣费"
    } else {
        "示例模式下可练习配置，不会产生扣费"
    };
    let item = |action, label, description, disabled: bool| Choice {
        action,
        label,
        description,
        checked: !disabled
            && matches!(
                (mode, action),
                (ProfileMode::Original, Action::Official)
                    | (ProfileMode::Account, Action::Account)
                    | (ProfileMode::Manual, Action::Manual)
                    | (ProfileMode::DeepSeek(_), Action::DeepSeek)
            ),
        disabled,
    };
    let manual = item(
        Action::Manual,
        "手动填写密钥",
        "粘贴在星芒创建的密钥",
        false,
    );
    let deepseek = item(
        Action::DeepSeek,
        "DeepSeek 开放平台",
        "使用您的 DeepSeek 密钥",
        false,
    );
    let codex_note = Some("Codex CLI 与 Codex 桌面端共用此配置");
    let ag_note = Some("Antigravity 与 Antigravity 命令行共用此设置");
    let (tool_key, tool_name, choices, note, more) = match tool {
        Tool::Claude => (
            0,
            "Claude Code",
            vec![
                item(Action::Account, "当前账号", acct, false),
                item(
                    Action::Official,
                    "Claude 账号",
                    "使用您的官方订阅登录",
                    false,
                ),
                manual,
            ],
            None,
            true,
        ),
        Tool::Codex => (
            1,
            "Codex CLI",
            vec![
                item(Action::Account, "当前账号", acct, false),
                item(
                    Action::Official,
                    "ChatGPT 账号",
                    "使用您的官方订阅登录",
                    false,
                ),
                manual,
                deepseek,
            ],
            codex_note,
            true,
        ),
        Tool::CodexDesktop => (
            2,
            "Codex 桌面端",
            vec![
                item(
                    Action::Account,
                    "当前账号",
                    "暂未开放，请从 Codex CLI 关联",
                    true,
                ),
                item(
                    Action::Official,
                    "ChatGPT 账号",
                    "使用您的官方订阅登录",
                    false,
                ),
                manual,
                deepseek,
            ],
            codex_note,
            true,
        ),
        Tool::Grok => (
            3,
            "Grok",
            vec![
                item(Action::Account, "当前账号", acct, false),
                item(Action::Official, "Grok 账号", "使用您的官方订阅登录", false),
                manual,
            ],
            None,
            true,
        ),
        Tool::AntigravityCli => (
            4,
            "Antigravity 命令行",
            vec![
                item(Action::Account, "当前账号", acct, false),
                item(
                    Action::Official,
                    "Google 账号",
                    "撤回共用的预览网关，再自行登录 Google",
                    false,
                ),
            ],
            ag_note,
            false,
        ),
        Tool::AntigravityDesktop => (
            5,
            "Antigravity",
            vec![
                item(
                    Action::Account,
                    "当前账号",
                    "暂未开放，请从 Antigravity 命令行关联",
                    true,
                ),
                item(
                    Action::Official,
                    "Google 账号",
                    "撤回共用的预览网关，再自行登录 Google",
                    false,
                ),
            ],
            ag_note,
            false,
        ),
        Tool::ClaudeDesktop => (
            6,
            "Claude Desktop",
            vec![
                item(
                    Action::Official,
                    "Claude 账号",
                    "暂未开放，暂不支持使用官方订阅登录",
                    true,
                ),
                manual,
            ],
            None,
            false,
        ),
        Tool::WorkBuddy => (7, "WorkBuddy", vec![manual], None, false),
    };
    MenuSpec {
        tool_key,
        tool_name,
        choices,
        note,
        more,
    }
}

fn action_icon(action: Action) -> I {
    match action {
        Action::Account => I::CircleUserRound,
        Action::Official => I::ShieldCheck,
        Action::Manual => I::KeyRound,
        Action::DeepSeek => I::Sparkles,
        Action::More => I::SlidersHorizontal,
    }
}

fn choice_row(
    tool_key: usize,
    choice: Choice,
    compact: bool,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let label_row = ToolsTheme::wrap_row(6.).child(
        div()
            .text_size(px(13.5))
            .line_height(px(19.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(if choice.disabled {
                theme.muted
            } else {
                theme.text
            }))
            .child(choice.label),
    );

    let text = stack()
        .flex_1()
        .min_w_0()
        .gap(px(2.))
        .child(label_row)
        .child(
            theme
                .detail_text(choice.description)
                .w_full()
                .text_color(rgb(if choice.disabled {
                    theme.muted
                } else {
                    theme.detail
                })),
        );

    if choice.disabled {
        return theme
            .disabled_row()
            .flex_shrink_0()
            .py(px(if compact { 8. } else { 10. }))
            .child(
                div()
                    .flex_shrink_0()
                    .child(glyph(I::Circle, 15.).text_color(rgb(theme.muted))),
            )
            .child(text)
            .when(choice.checked, |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .child(glyph(I::Check, 15.).text_color(rgb(theme.muted))),
                )
            })
            .child(theme.badge("未开放", Tone::Neutral));
    }

    let action = choice.action;
    let lead = if choice.checked {
        glyph(I::CircleCheck, 16.).text_color(rgb(theme.accent))
    } else {
        glyph(action_icon(action), 15.).text_color(rgb(theme.detail))
    };
    let btn = theme
        .choice_row(
            theme.action(
                ("source-menu", tool_key * 8 + action as usize),
                move |s, w, c| s.source_action(action, w, c),
                cx,
            ),
            choice.checked,
        )
        .aria_label(choice.label)
        .py(px(if compact { 8. } else { 10. }))
        .child(div().flex_shrink_0().child(lead))
        .child(text)
        .when(choice.checked, |d| {
            d.child(
                row()
                    .flex_shrink_0()
                    .gap(px(6.))
                    .child(theme.badge("编辑中", Tone::Accent))
                    .child(
                        div()
                            .text_color(rgb(theme.accent))
                            .child(glyph(I::Check, 15.)),
                    ),
            )
        })
        .when(!choice.checked, |d| {
            d.child(
                div()
                    .flex_shrink_0()
                    .text_color(rgb(theme.muted))
                    .child(glyph(I::ArrowRight, 14.)),
            )
        });
    div().w_full().min_w_0().flex_shrink_0().child(btn)
}

pub(super) fn allowed(tool: Tool, action: Action) -> bool {
    let spec = build(tool, ProfileMode::Account, false);
    (action == Action::More && spec.more)
        || spec
            .choices
            .iter()
            .any(|ch| !ch.disabled && ch.action == action)
}

pub(super) fn render(
    tool: Tool,
    mode: ProfileMode,
    connected: bool,
    width: f32,
    theme: ToolsTheme,
    cx: &Context<Desk>,
) -> Div {
    let spec = build(tool, mode, connected);
    let size = LayoutSize::from_width(width);
    let compact = size.is_compact();
    let cancel = theme.control(
        "source-menu-cancel",
        Desk::dismiss_tool,
        Some(I::X),
        "取消",
        ButtonKind::Ghost,
        cx,
    );
    let header = ToolsTheme::wrap_row(8.)
        .child(
            row()
                .size(px(28.))
                .flex_shrink_0()
                .justify_center()
                .rounded(px(8.))
                .bg(rgb(theme.accent_soft))
                .border_1()
                .border_color(rgb(theme.accent_border))
                .child(glyph(I::SlidersHorizontal, 15.).text_color(rgb(theme.accent))),
        )
        .child(theme.heading("用哪个账号使用 AI").flex_1().min_w_0())
        .child(cancel);

    let active = spec.choices.iter().any(|choice| choice.checked);
    let meta = ToolsTheme::wrap_row(6.)
        .child(theme.badge(spec.tool_name, Tone::Neutral))
        .when(active, |d| d.child(theme.badge(chip(mode), Tone::Accent)))
        .when(!connected, |d| d.child(theme.badge("示例模式", Tone::Info)));

    let status = if connected {
        theme.detail_text(status_hint(true)).w_full()
    } else {
        theme
            .banner(I::Info, Tone::Info, status_hint(false))
            .py(px(if compact { 7. } else { 9. }))
    };

    let list = stack()
        .w_full()
        .gap(px(if compact { 6. } else { 8. }))
        .children(
            spec.choices
                .into_iter()
                .map(|c| choice_row(spec.tool_key, c, compact, theme, cx)),
        );

    theme
        .card_for(width)
        .child(header)
        .child(meta)
        .child(status)
        .child(list)
        .when_some(spec.note, |d, note| {
            d.child(
                theme
                    .banner(I::Info, Tone::Ok, note)
                    .py(px(if compact { 7. } else { 9. })),
            )
        })
        .when(spec.more, |d| {
            let more = theme
                .choice_row(
                    theme.action(
                        ("source-menu", spec.tool_key * 8 + Action::More as usize),
                        |s, w, c| s.source_action(Action::More, w, c),
                        cx,
                    ),
                    false,
                )
                .py(px(if compact { 8. } else { 10. }))
                .child(
                    div()
                        .flex_shrink_0()
                        .child(glyph(I::SlidersHorizontal, 15.).text_color(rgb(theme.info))),
                )
                .child(
                    stack().flex_1().min_w_0().gap(px(1.)).child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(theme.text))
                            .child("更多配置…"),
                    ),
                )
                .child(
                    div()
                        .flex_shrink_0()
                        .text_color(rgb(theme.muted))
                        .child(glyph(I::ArrowRight, 14.)),
                );
            d.child(theme.divider()).child(more)
        })
}

#[cfg(test)]
mod tests {
    use super::{Action, MenuSpec, ProfileMode, Tool, build, chip, status_hint};

    #[test]
    fn inactive_sources_do_not_dispatch() {
        assert!(super::allowed(Tool::AntigravityCli, Action::Official));
        assert!(super::allowed(Tool::AntigravityDesktop, Action::Official));
        assert!(!super::allowed(Tool::AntigravityDesktop, Action::Account));
        assert!(!super::allowed(Tool::Grok, Action::DeepSeek));
        assert!(!super::allowed(Tool::ClaudeDesktop, Action::More));
        assert!(super::allowed(Tool::Codex, Action::DeepSeek));
    }

    fn rows(spec: &MenuSpec) -> Vec<(Action, &'static str, bool, bool)> {
        spec.choices
            .iter()
            .map(|c| (c.action, c.label, c.checked, c.disabled))
            .collect()
    }

    #[test]
    fn chip_and_status_distinguish_editing_and_demo() {
        assert_eq!(chip(ProfileMode::Account), "当前账号");
        assert_eq!(chip(ProfileMode::Manual), "自己的密钥");
        assert_eq!(chip(ProfileMode::DeepSeek("deepseek-chat")), "DeepSeek");
        assert!(!status_hint(true).contains("已切换"));
        assert!(status_hint(false).contains("示例模式") && status_hint(false).contains("计费"));
    }

    #[test]
    fn support_matrix_order_names_and_availability() {
        let claude = build(Tool::Claude, ProfileMode::Account, true);
        assert_eq!(
            rows(&claude),
            [
                (Action::Account, "当前账号", true, false),
                (Action::Official, "Claude 账号", false, false),
                (Action::Manual, "手动填写密钥", false, false)
            ]
        );
        assert!(claude.more && claude.note.is_none());

        let codex = build(Tool::Codex, ProfileMode::DeepSeek("deepseek-chat"), true);
        assert_eq!(
            rows(&codex),
            [
                (Action::Account, "当前账号", false, false),
                (Action::Official, "ChatGPT 账号", false, false),
                (Action::Manual, "手动填写密钥", false, false),
                (Action::DeepSeek, "DeepSeek 开放平台", true, false),
            ]
        );
        assert_eq!(codex.note, Some("Codex CLI 与 Codex 桌面端共用此配置"));
        assert!(codex.more);

        let cd = build(Tool::CodexDesktop, ProfileMode::Manual, true);
        assert!(
            cd.choices[0].disabled
                && cd.choices[0].description.contains("Codex CLI")
                && cd.choices[1].label == "ChatGPT 账号"
                && !cd.choices[1].disabled
        );
        assert!(
            cd.choices[2].checked
                && cd.choices[3].action == Action::DeepSeek
                && cd.note == codex.note
                && cd.more
        );

        let grok = build(Tool::Grok, ProfileMode::Manual, true);
        assert_eq!(
            rows(&grok),
            [
                (Action::Account, "当前账号", false, false),
                (Action::Official, "Grok 账号", false, false),
                (Action::Manual, "手动填写密钥", true, false)
            ]
        );
        assert!(grok.more && grok.note.is_none());

        let ag = build(Tool::AntigravityCli, ProfileMode::Account, true);
        assert_eq!(
            rows(&ag),
            [
                (Action::Account, "当前账号", true, false),
                (Action::Official, "Google 账号", false, false)
            ]
        );
        assert!(
            ag.choices[1].description.contains("共用")
                && !ag.more
                && ag.note == Some("Antigravity 与 Antigravity 命令行共用此设置")
        );

        let agd = build(Tool::AntigravityDesktop, ProfileMode::Account, true);
        assert!(
            agd.choices[0].disabled
                && agd.choices[0].description.contains("Antigravity 命令行")
                && !agd.choices[1].disabled
                && !agd.more
                && agd.note == ag.note
        );

        let cld = build(Tool::ClaudeDesktop, ProfileMode::Manual, true);
        assert_eq!(
            rows(&cld),
            [
                (Action::Official, "Claude 账号", false, true),
                (Action::Manual, "手动填写密钥", true, false)
            ]
        );
        assert!(cld.choices[0].description.contains("未开放") && !cld.more && cld.note.is_none());

        let wb = build(Tool::WorkBuddy, ProfileMode::Manual, true);
        assert_eq!(rows(&wb), [(Action::Manual, "手动填写密钥", true, false)]);
        assert!(!wb.more && wb.note.is_none());
    }

    #[test]
    fn shared_google_mode_checks_only_the_official_choice() {
        for tool in [Tool::AntigravityCli, Tool::AntigravityDesktop] {
            let menu = build(tool, ProfileMode::Original, true);
            assert!(!menu.choices[0].checked && menu.choices[1].checked);
        }
    }

    #[test]
    fn official_unchecked_and_demo_mode_avoids_billing() {
        for mode in [
            ProfileMode::Account,
            ProfileMode::Manual,
            ProfileMode::DeepSeek("deepseek-chat"),
        ] {
            let spec = build(Tool::Codex, mode, false);
            assert!(
                !spec.choices[1].checked
                    && spec.choices[0].description.contains("示例模式")
                    && !spec.choices[0].description.contains("按用量")
            );
        }
        assert_eq!(
            build(Tool::Claude, ProfileMode::Account, true).choices[0].description,
            "按用量从当前账号扣费"
        );
    }
}
